import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { z } from 'zod';
import { FAKE_API_KEY } from './__fixtures__/llm-fixtures';
import { AnthropicLlmProvider } from './anthropic.provider';
import { DisabledLlmProvider } from './disabled.provider';
import { LlmError } from './llm-error';
import { estimateCostMicroUsd, LLM_CONFIG_DEFAULTS, readLlmConfig } from './llm.config';
import { createLlmProvider, LlmModule } from './llm.module';
import { LLM_PROVIDER, LlmProvider, zodOutput } from './llm.types';

const cfg = (values: Record<string, string>) => ({ get: (k: string) => values[k] }) as any;
const quietLogger = () => ({ log: jest.fn(), warn: jest.fn() });

describe('readLlmConfig', () => {
    it('defaults to the disabled provider', () => {
        const c = readLlmConfig();
        expect(c).toMatchObject({ ...LLM_CONFIG_DEFAULTS, pricing: null });
        expect(c.provider).toBe('disabled');
        expect(c.model).toBeNull(); // no assumed production model
        expect(c.refusalFallback).toBe(false); // off until compatibility is established
        expect(c.apiKey).toBeUndefined();
    });

    it('reads every setting', () => {
        const c = readLlmConfig(
            cfg({
                COACH_LLM_PROVIDER: ' Anthropic ',
                ANTHROPIC_API_KEY: FAKE_API_KEY,
                COACH_LLM_MODEL: 'some-other-model',
                COACH_LLM_MAX_OUTPUT_TOKENS: '1000',
                COACH_LLM_TIMEOUT_MS: '20000',
                COACH_LLM_MAX_RETRIES: '0',
                COACH_LLM_EFFORT: 'none',
                COACH_LLM_REFUSAL_FALLBACK: 'off',
                COACH_LLM_PROMPT_CACHE: 'false',
                COACH_LLM_PRICE_INPUT_USD_PER_MTOK: '3',
                COACH_LLM_PRICE_OUTPUT_USD_PER_MTOK: '15',
            }),
        );
        expect(c).toMatchObject({
            provider: 'anthropic',
            model: 'some-other-model',
            maxOutputTokens: 1_000,
            timeoutMs: 20_000,
            maxRetries: 0,
            effort: null,
            refusalFallback: false,
            promptCaching: false,
            pricing: { inputPerMTok: 3, outputPerMTok: 15 },
        });
        expect(c.apiKey).toBe(FAKE_API_KEY);
    });

    it('keeps the API key out of logs, spreads and JSON', () => {
        const c = readLlmConfig(cfg({ COACH_LLM_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: FAKE_API_KEY }));
        expect(JSON.stringify(c)).not.toContain(FAKE_API_KEY);
        expect(JSON.stringify({ ...c })).not.toContain(FAKE_API_KEY);
        expect(require('util').inspect(c)).not.toContain(FAKE_API_KEY);
        expect(Object.keys(c)).not.toContain('apiKey');
    });

    it('falls back to defaults for out-of-range or malformed values', () => {
        const c = readLlmConfig(
            cfg({
                COACH_LLM_MAX_OUTPUT_TOKENS: '999999',
                COACH_LLM_TIMEOUT_MS: '5',
                COACH_LLM_MAX_RETRIES: '50',
                COACH_LLM_EFFORT: 'extreme',
                COACH_LLM_REFUSAL_FALLBACK: 'maybe', // not a boolean → default (off)
                COACH_LLM_PRICE_INPUT_USD_PER_MTOK: '3', // output price missing → no pricing
            }),
        );
        expect(c).toMatchObject({
            maxOutputTokens: LLM_CONFIG_DEFAULTS.maxOutputTokens,
            timeoutMs: LLM_CONFIG_DEFAULTS.timeoutMs,
            maxRetries: LLM_CONFIG_DEFAULTS.maxRetries,
            effort: 'low',
            refusalFallback: false,
            pricing: null,
        });
    });

    it('estimates cost in micro-USD, defaulting cache prices to the input price', () => {
        const usage = { inputTokens: 1_000, outputTokens: 100, cacheReadTokens: 500, cacheWriteTokens: 10 };
        expect(estimateCostMicroUsd(null, usage)).toBeNull();
        expect(estimateCostMicroUsd({ inputPerMTok: 2, outputPerMTok: 10 }, usage)).toBe(2_000 + 1_000 + 1_000 + 20);
        expect(estimateCostMicroUsd({ inputPerMTok: 2, outputPerMTok: 10, cacheReadPerMTok: 0.2, cacheWritePerMTok: 2.5 }, usage)).toBe(2_000 + 1_000 + 100 + 25);
    });
});

describe('createLlmProvider', () => {
    it('is disabled by default and never calls out', async () => {
        const provider = createLlmProvider(readLlmConfig());
        expect(provider).toBeInstanceOf(DisabledLlmProvider);
        expect(provider.describe()).toMatchObject({ provider: 'disabled', model: null, disabledReason: 'not_configured', capabilities: { enabled: false } });
        const err = await provider.generateStructured({ system: 's', user: 'u', output: zodOutput('x', z.object({})) }).catch((e) => e);
        expect(err).toBeInstanceOf(LlmError);
        expect(err).toMatchObject({ category: 'disabled', retryable: false });
        expect(err.isProviderFailure).toBe(false);
    });

    it('stays disabled when Anthropic is selected without a key', () => {
        const logger = quietLogger();
        const provider = createLlmProvider(readLlmConfig(cfg({ COACH_LLM_PROVIDER: 'anthropic' })), { logger });
        expect(provider.describe()).toMatchObject({ disabledReason: 'missing_api_key' });
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('ANTHROPIC_API_KEY is not set'));
    });

    it('stays disabled when no model is configured', () => {
        const logger = quietLogger();
        const provider = createLlmProvider(readLlmConfig(cfg({ COACH_LLM_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: FAKE_API_KEY })), { logger });
        expect(provider.describe()).toMatchObject({ disabledReason: 'missing_model' });
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('COACH_LLM_MODEL is not set'));
    });

    it('ignores refusal fallback for a model where it is not documented', () => {
        const logger = quietLogger();
        const factory = jest.fn(() => ({ beta: { messages: { create: jest.fn() } } }));
        const on = { COACH_LLM_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: FAKE_API_KEY, COACH_LLM_REFUSAL_FALLBACK: 'on' };
        const unknown = createLlmProvider(readLlmConfig(cfg({ ...on, COACH_LLM_MODEL: 'claude-some-future-model' })), { logger, anthropicClient: factory });
        expect(unknown.capabilities.refusalFallback).toBe(false);
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('COACH_LLM_REFUSAL_FALLBACK ignored'));
        const listed = createLlmProvider(readLlmConfig(cfg({ ...on, COACH_LLM_MODEL: 'claude-sonnet-5-5' })), { logger: quietLogger(), anthropicClient: factory });
        expect(listed.capabilities.refusalFallback).toBe(true);
        const off = createLlmProvider(readLlmConfig(cfg({ ...on, COACH_LLM_REFUSAL_FALLBACK: '', COACH_LLM_MODEL: 'claude-sonnet-5-5' })), { logger: quietLogger(), anthropicClient: factory });
        expect(off.capabilities.refusalFallback).toBe(false);
    });

    it('stays disabled for an unknown provider', () => {
        const logger = quietLogger();
        const provider = createLlmProvider(readLlmConfig(cfg({ COACH_LLM_PROVIDER: 'openai', ANTHROPIC_API_KEY: FAKE_API_KEY })), { logger });
        expect(provider.describe()).toMatchObject({ disabledReason: 'unknown_provider' });
    });

    it('builds the Anthropic adapter with a key, and never logs the key', () => {
        const logger = quietLogger();
        const factory = jest.fn(() => ({ beta: { messages: { create: jest.fn() } } }));
        const provider = createLlmProvider(
            readLlmConfig(cfg({ COACH_LLM_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: FAKE_API_KEY, COACH_LLM_MODEL: 'claude-opus-5-5' })),
            { logger, anthropicClient: factory },
        );
        expect(provider).toBeInstanceOf(AnthropicLlmProvider);
        expect(factory).toHaveBeenCalledWith(FAKE_API_KEY, expect.any(Object));
        const logged = JSON.stringify([...logger.log.mock.calls, ...logger.warn.mock.calls]);
        expect(logged).toContain('claude-opus-5-5');
        expect(logged).not.toContain(FAKE_API_KEY);
    });

    it('builds a real SDK client without network access at construction', () => {
        const provider = createLlmProvider(
            readLlmConfig(cfg({ COACH_LLM_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: FAKE_API_KEY, COACH_LLM_MODEL: 'any-model' })),
            { logger: quietLogger() },
        );
        expect(provider.capabilities.enabled).toBe(true);
        expect(JSON.stringify(provider)).not.toContain(FAKE_API_KEY);
    });
});

describe('LlmModule', () => {
    it('provides the disabled provider when nothing is configured', async () => {
        const moduleRef = await Test.createTestingModule({
            imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, ignoreEnvVars: true, load: [() => ({})] }), LlmModule],
        }).compile();
        expect(moduleRef.get<LlmProvider>(LLM_PROVIDER)).toBeInstanceOf(DisabledLlmProvider);
        await moduleRef.close();
    });
});

describe('zodOutput', () => {
    it('produces a JSON Schema and a validator from one Zod schema', () => {
        const spec = zodOutput('pair', z.object({ a: z.number() }).strict());
        expect(spec.jsonSchema).toMatchObject({ type: 'object', properties: { a: { type: 'number' } }, additionalProperties: false });
        expect(spec.validate({ a: 1 })).toEqual({ status: 'valid', value: { a: 1 } });
        expect(spec.validate({ a: 'x' })).toMatchObject({ status: 'invalid', issues: [expect.stringContaining('a:')] });
        expect(spec.validate(null)).toMatchObject({ status: 'invalid', issues: [expect.stringContaining('(root)')] });
    });
});
