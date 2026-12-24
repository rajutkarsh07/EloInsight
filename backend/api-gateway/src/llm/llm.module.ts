import { Logger, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AnthropicLlmProvider, AnthropicMessagesClient, createAnthropicClient, supportsRefusalFallback } from './anthropic.provider';
import { DisabledLlmProvider } from './disabled.provider';
import { LlmConfig, readLlmConfig } from './llm.config';
import { LLM_PROVIDER, LlmProvider } from './llm.types';

export interface LlmFactoryOptions {
    /** Replace the SDK client (tests). */
    anthropicClient?: (apiKey: string, cfg: LlmConfig) => AnthropicMessagesClient;
    logger?: Pick<Logger, 'log' | 'warn'>;
}

/**
 * Choose the provider from configuration. Disabled is the default and the
 * answer to every misconfiguration: the gateway starts and the coach
 * reports itself unavailable, rather than failing at request time.
 */
export function createLlmProvider(cfg: LlmConfig, opts: LlmFactoryOptions = {}): LlmProvider {
    const logger = opts.logger ?? new Logger('LlmProvider');
    switch (cfg.provider) {
        case 'disabled':
            return new DisabledLlmProvider('not_configured');
        case 'anthropic': {
            if (!cfg.apiKey) {
                logger.warn('COACH_LLM_PROVIDER=anthropic but ANTHROPIC_API_KEY is not set: AI coach disabled');
                return new DisabledLlmProvider('missing_api_key');
            }
            if (!cfg.model) {
                logger.warn('COACH_LLM_PROVIDER=anthropic but COACH_LLM_MODEL is not set: AI coach disabled');
                return new DisabledLlmProvider('missing_model');
            }
            if (cfg.refusalFallback && !supportsRefusalFallback(cfg.model)) {
                logger.warn(`COACH_LLM_REFUSAL_FALLBACK ignored: not documented for model ${cfg.model}`);
            }
            const client = opts.anthropicClient?.(cfg.apiKey, cfg) ?? createAnthropicClient(cfg.apiKey, cfg);
            const provider = new AnthropicLlmProvider(client, { ...cfg, model: cfg.model });
            // Model and limits only; never the key.
            logger.log(
                `AI coach provider: anthropic, model ${cfg.model}, max ${cfg.maxOutputTokens} output tokens, ` +
                    `timeout ${cfg.timeoutMs} ms, refusal fallback ${provider.capabilities.refusalFallback ? 'on' : 'off'}`,
            );
            return provider;
        }
        default:
            logger.warn(`Unknown COACH_LLM_PROVIDER "${cfg.provider.slice(0, 40)}": AI coach disabled`);
            return new DisabledLlmProvider('unknown_provider');
    }
}

/** Provides `LLM_PROVIDER` (used by CoachModule). */
@Module({
    providers: [{ provide: LLM_PROVIDER, useFactory: (config: ConfigService) => createLlmProvider(readLlmConfig(config)), inject: [ConfigService] }],
    exports: [LLM_PROVIDER],
})
export class LlmModule {}
