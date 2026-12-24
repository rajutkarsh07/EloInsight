import { FAKE_API_KEY, message, REQUEST } from './__fixtures__/llm-fixtures';
import { AnthropicLlmProvider, createAnthropicClient, REFUSAL_FALLBACK_BETA } from './anthropic.provider';
import { LlmError } from './llm-error';

/**
 * The real SDK client over a fake `fetch`: checks what actually goes on the
 * wire, and how the SDK's retries and timeouts behave, without any network
 * access or API cost.
 */
interface Captured {
    url: string;
    method: string;
    headers: Headers;
    body: any;
}

type Reply = { status: number; body?: unknown; headers?: Record<string, string> } | 'hang';

function fakeFetch(replies: Reply[]) {
    const calls: Captured[] = [];
    const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (!url.startsWith('https://api.anthropic.com/')) throw new Error(`unexpected host in test: ${url}`);
        calls.push({ url, method: init?.method ?? 'GET', headers: new Headers(init?.headers), body: init?.body ? JSON.parse(String(init.body)) : undefined });
        const reply = replies[Math.min(calls.length - 1, replies.length - 1)];
        if (reply === 'hang') {
            return new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
            });
        }
        return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), {
            status: reply.status,
            headers: { 'content-type': 'application/json', 'request-id': `req_${calls.length}`, ...(reply.headers ?? {}) },
        });
    }) as typeof fetch;
    return { impl, calls };
}

const CFG = {
    model: 'claude-opus-5-5',
    maxOutputTokens: 1_500,
    timeoutMs: 2_000,
    maxRetries: 1,
    effort: 'low' as const,
    refusalFallback: true,
    promptCaching: true,
    pricing: null,
};

function providerWith(replies: Reply[], cfg: Partial<typeof CFG> = {}) {
    const merged = { ...CFG, ...cfg };
    const fetch = fakeFetch(replies);
    const client = createAnthropicClient(FAKE_API_KEY, merged, fetch.impl);
    return { provider: new AnthropicLlmProvider(client, merged), calls: fetch.calls };
}

const errorBody = (type: string) => ({ type: 'error', error: { type, message: 'nope' } });
// Keep SDK retry back-off short.
const fast = { 'retry-after-ms': '1' };

describe('Anthropic adapter on the wire (fake fetch, no network)', () => {
    const saved = { ...process.env };
    beforeAll(() => {
        // Hostile environment: none of these may change where or how we authenticate.
        process.env.ANTHROPIC_BASE_URL = 'https://attacker.example';
        process.env.ANTHROPIC_AUTH_TOKEN = 'env-token-should-not-be-used';
        process.env.ANTHROPIC_API_KEY = 'env-key-should-not-be-used';
    });
    afterAll(() => {
        process.env = saved;
    });

    it('sends the expected HTTP request', async () => {
        const { provider, calls } = providerWith([{ status: 200, body: message() }]);
        const result = await provider.generateStructured(REQUEST);
        expect(result.value).toEqual({ answer: 'Qh4#', confidence: 'high' });
        expect(result.requestId).toBe('req_1');

        expect(calls).toHaveLength(1);
        const [call] = calls;
        expect(call.method).toBe('POST');
        expect(call.url).toMatch(/^https:\/\/api\.anthropic\.com\/v1\/messages(\?|$)/);
        // SDK 1.x sends the API key as a bearer token; it must be our key,
        // not ANTHROPIC_AUTH_TOKEN / ANTHROPIC_API_KEY from the environment.
        expect(call.headers.get('authorization')).toBe(`Bearer ${FAKE_API_KEY}`);
        expect(call.headers.get('anthropic-beta')).toContain(REFUSAL_FALLBACK_BETA);
        expect(call.headers.get('anthropic-version')).toBeTruthy();
        expect(call.body).toEqual({
            model: 'claude-opus-5-5',
            max_tokens: 1_500,
            system: [{ type: 'text', text: REQUEST.system, cache_control: { type: 'ephemeral' } }],
            messages: [{ role: 'user', content: REQUEST.user }],
            output_config: { effort: 'low', format: { type: 'json_schema', schema: expect.objectContaining({ type: 'object' }) } },
            fallbacks: 'default',
        });
        expect(call.body).not.toHaveProperty('betas');
    });

    it('lets the SDK retry an overload once (maxRetries=1), then succeeds', async () => {
        const { provider, calls } = providerWith([{ status: 529, body: errorBody('overloaded_error'), headers: fast }, { status: 200, body: message() }]);
        await expect(provider.generateStructured(REQUEST)).resolves.toMatchObject({ value: { answer: 'Qh4#' } });
        expect(calls).toHaveLength(2);
    });

    it('stops after the configured retries and reports rate_limited', async () => {
        const { provider, calls } = providerWith([{ status: 429, body: errorBody('rate_limit_error'), headers: fast }]);
        const err = (await provider.generateStructured(REQUEST).catch((e) => e)) as LlmError;
        expect(err).toBeInstanceOf(LlmError);
        expect(err.category).toBe('rate_limited');
        expect(calls).toHaveLength(2); // first try + 1 retry
    });

    it('never retries with maxRetries=0', async () => {
        const { provider, calls } = providerWith([{ status: 500, body: errorBody('api_error'), headers: fast }], { maxRetries: 0 });
        await expect(provider.generateStructured(REQUEST)).rejects.toMatchObject({ category: 'provider_error', status: 500 });
        expect(calls).toHaveLength(1);
    });

    it('does not retry an authentication failure, and does not leak the key', async () => {
        const { provider, calls } = providerWith([{ status: 401, body: errorBody('authentication_error') }]);
        const err = (await provider.generateStructured(REQUEST).catch((e) => e)) as LlmError;
        expect(err.category).toBe('authentication');
        expect(calls).toHaveLength(1);
        const surface = `${err.message} ${err.stack} ${JSON.stringify(err)} ${require('util').inspect(err)}`;
        expect(surface).not.toContain(FAKE_API_KEY);
    });

    it('times out a hanging request at the deadline, across retries', async () => {
        const { provider, calls } = providerWith(['hang'], { timeoutMs: 1_000, maxRetries: 3 });
        const started = Date.now();
        await expect(provider.generateStructured({ ...REQUEST, timeoutMs: 150 })).rejects.toMatchObject({ category: 'timeout' });
        expect(Date.now() - started).toBeLessThan(1_000);
        expect(calls.length).toBeGreaterThanOrEqual(1);
    });

    it('surfaces a refusal returned as a normal 200 reply', async () => {
        const { provider } = providerWith([
            { status: 200, body: message({ stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'general_harms', explanation: null } as any, text: '' }) },
        ]);
        await expect(provider.generateStructured(REQUEST)).rejects.toMatchObject({ category: 'refused', refusalCategory: 'general_harms' });
    });
});
