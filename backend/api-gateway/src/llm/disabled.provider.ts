import { LlmError } from './llm-error';
import { LlmCapabilities, LlmProvider, LlmProviderDescription, StructuredResult } from './llm.types';

export type DisabledReason = 'not_configured' | 'missing_api_key' | 'missing_model' | 'unknown_provider';

/**
 * The safe default: used when no provider is configured or its credentials
 * are missing. It never makes a network call; every request fails fast
 * with `LlmError('disabled')` so callers can show "AI coach unavailable".
 */
export class DisabledLlmProvider implements LlmProvider {
    readonly id = 'disabled';
    readonly capabilities: LlmCapabilities = Object.freeze({
        enabled: false,
        structuredOutput: 'none',
        promptCaching: false,
        refusalFallback: false,
        cancellation: false,
        maxOutputTokens: 0,
        timeoutMs: 0,
    });

    constructor(readonly reason: DisabledReason = 'not_configured') {}

    describe(): LlmProviderDescription {
        return { provider: this.id, model: null, capabilities: this.capabilities, disabledReason: this.reason };
    }

    async generateStructured<T>(): Promise<StructuredResult<T>> {
        throw new LlmError('disabled', { provider: this.id, retryable: false });
    }
}
