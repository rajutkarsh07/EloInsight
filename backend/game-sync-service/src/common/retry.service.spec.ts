import { Logger } from '@nestjs/common';
import { RetryService } from './retry.service';

function configWith(values: Record<string, unknown> = {}): any {
    return { get: jest.fn((key: string, def: unknown) => (key in values ? values[key] : def)) };
}

/** Run `promise` to completion while letting fake timers fire. */
async function settle<T>(promise: Promise<T>): Promise<{ value?: T; error?: Error }> {
    const outcome = promise.then(
        (value) => ({ value }),
        (error: Error) => ({ error }),
    );
    await jest.runAllTimersAsync();
    return outcome;
}

describe('RetryService', () => {
    let setTimeoutSpy: jest.SpyInstance;

    beforeAll(() => Logger.overrideLogger(false));
    beforeEach(() => {
        jest.useFakeTimers();
        setTimeoutSpy = jest.spyOn(global, 'setTimeout');
    });
    afterEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
    });

    const sleepDelays = () => setTimeoutSpy.mock.calls.map((call) => call[1]);

    it('returns the result without retrying when the first attempt succeeds', async () => {
        const fn = jest.fn().mockResolvedValue('ok');
        const { value } = await settle(new RetryService(configWith()).execute(fn, 'ctx'));
        expect(value).toBe('ok');
        expect(fn).toHaveBeenCalledTimes(1);
        expect(sleepDelays()).toEqual([]);
    });

    it('retries a 429 with exponential backoff and then succeeds', async () => {
        const fn = jest
            .fn()
            .mockRejectedValueOnce(new Error('Request failed with status code 429'))
            .mockRejectedValueOnce(new Error('Request failed with status code 429'))
            .mockResolvedValue('games');

        const { value } = await settle(new RetryService(configWith()).execute(fn, 'ctx'));

        expect(value).toBe('games');
        expect(fn).toHaveBeenCalledTimes(3);
        expect(sleepDelays()).toEqual([1000, 2000]);
    });

    it('gives up after maxRetries and rethrows the last error', async () => {
        const fn = jest.fn().mockRejectedValue(new Error('Request failed with status code 503'));

        const { error } = await settle(new RetryService(configWith()).execute(fn, 'ctx'));

        expect(error?.message).toBe('Request failed with status code 503');
        expect(fn).toHaveBeenCalledTimes(4); // 1 attempt + 3 retries (MAX_RETRIES default)
        expect(sleepDelays()).toEqual([1000, 2000, 4000]);
    });

    it('honours configured retry settings and caps the delay at 30s', async () => {
        const service = new RetryService(configWith({ MAX_RETRIES: 5, RETRY_DELAY_MS: 10000, RETRY_MULTIPLIER: 3 }));
        const fn = jest.fn().mockRejectedValue(new Error('socket hang up ECONNRESET'));

        const { error } = await settle(service.execute(fn, 'ctx'));

        expect(error?.message).toContain('ECONNRESET');
        expect(fn).toHaveBeenCalledTimes(6);
        expect(sleepDelays()).toEqual([10000, 30000, 30000, 30000, 30000]);
    });

    it('lets per-call options override the defaults', async () => {
        const fn = jest.fn().mockRejectedValue(new Error('timeout of 120000ms exceeded'));
        const { error } = await settle(
            new RetryService(configWith()).execute(fn, 'ctx', { maxRetries: 2, delayMs: 50 }),
        );
        expect(error).toBeInstanceOf(Error);
        expect(fn).toHaveBeenCalledTimes(3);
        expect(sleepDelays()).toEqual([50, 100]);
    });

    it.each(['400', '401', '403', '404'])('does not retry client error %s', async (status) => {
        const fn = jest.fn().mockRejectedValue(new Error(`Request failed with status code ${status}`));
        const { error } = await settle(new RetryService(configWith()).execute(fn, 'ctx'));
        expect(error?.message).toContain(status);
        expect(fn).toHaveBeenCalledTimes(1);
        expect(sleepDelays()).toEqual([]);
    });

    it.each(['500', '502', '503', '504', 'rate limit exceeded', 'Network Error', 'ECONNREFUSED', 'weird'])(
        'retries transient error "%s"',
        async (message) => {
            const fn = jest.fn().mockRejectedValueOnce(new Error(message)).mockResolvedValue(1);
            const { value } = await settle(new RetryService(configWith()).execute(fn, 'ctx'));
            expect(value).toBe(1);
            expect(fn).toHaveBeenCalledTimes(2);
        },
    );

    it('uses a custom shouldRetry predicate', async () => {
        const fn = jest.fn().mockRejectedValue(new Error('500'));
        const { error } = await settle(
            new RetryService(configWith()).execute(fn, 'ctx', { shouldRetry: () => false }),
        );
        expect(error?.message).toBe('500');
        expect(fn).toHaveBeenCalledTimes(1);
    });

    it('wraps non-Error rejections in an Error', async () => {
        const fn = jest.fn().mockRejectedValue('plain string failure');
        const { error } = await settle(new RetryService(configWith()).execute(fn, 'ctx', { maxRetries: 1 }));
        expect(error).toBeInstanceOf(Error);
        expect(error?.message).toBe('plain string failure');
        expect(fn).toHaveBeenCalledTimes(2);
    });
});
