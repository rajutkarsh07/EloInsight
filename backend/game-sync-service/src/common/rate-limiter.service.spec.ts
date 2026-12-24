import { Logger } from '@nestjs/common';
import { RateLimiterService } from './rate-limiter.service';

const config: any = { get: jest.fn((_key: string, def: unknown) => def) };

describe('RateLimiterService', () => {
    beforeAll(() => Logger.overrideLogger(false));
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('runs scheduled work and returns its result', async () => {
        const limiter = new RateLimiterService(config);
        const result = limiter.schedule('lichess', async () => 42);
        await jest.advanceTimersByTimeAsync(100);
        await expect(result).resolves.toBe(42);
    });

    it('throws for a platform without a limiter', () => {
        const limiter = new RateLimiterService(config);
        expect(() => limiter.getLimiter('fide' as any)).toThrow('No rate limiter configured for platform: fide');
    });

    it('spaces Chess.com requests ~200ms apart (minTime)', async () => {
        const limiter = new RateLimiterService(config);
        let ran = 0;
        const jobs = [1, 2, 3].map(() => limiter.schedule('chess.com', async () => ++ran));

        await jest.advanceTimersByTimeAsync(100);
        expect(ran).toBe(1);
        await jest.advanceTimersByTimeAsync(200);
        expect(ran).toBe(2);
        await jest.advanceTimersByTimeAsync(200);
        expect(ran).toBe(3);
        await expect(Promise.all(jobs)).resolves.toEqual([1, 2, 3]);
    });

    it('stops at the configured reservoir and resumes after the refresh window', async () => {
        const tight: any = {
            get: jest.fn((key: string, def: unknown) =>
                ({ LICHESS_RATE_LIMIT: 2, LICHESS_RATE_WINDOW: 5000 } as Record<string, unknown>)[key] ?? def,
            ),
        };
        const limiter = new RateLimiterService(tight);
        let ran = 0;
        const jobs = [1, 2, 3].map(() => limiter.schedule('lichess', async () => ++ran));

        await jest.advanceTimersByTimeAsync(1000);
        expect(ran).toBe(2); // reservoir of 2 exhausted, third job waits

        await jest.advanceTimersByTimeAsync(5000);
        expect(ran).toBe(3);
        await expect(Promise.all(jobs)).resolves.toEqual([1, 2, 3]);
    });

    it('re-runs a failing (e.g. 429) job with backoff until it succeeds', async () => {
        const limiter = new RateLimiterService(config);
        const fn = jest
            .fn()
            .mockRejectedValueOnce(new Error('Request failed with status code 429'))
            .mockResolvedValue('archive');

        const result = limiter.schedule('chess.com', fn);
        await jest.advanceTimersByTimeAsync(999);
        expect(fn).toHaveBeenCalledTimes(1);
        await jest.advanceTimersByTimeAsync(500);

        await expect(result).resolves.toBe('archive');
        expect(fn).toHaveBeenCalledTimes(2);
    });

    it('gives up after 3 limiter-level retries', async () => {
        const limiter = new RateLimiterService(config);
        const fn = jest.fn().mockRejectedValue(new Error('Request failed with status code 429'));
        const outcome = limiter.schedule('lichess', fn).catch((e: Error) => e);

        await jest.advanceTimersByTimeAsync(10000);

        expect((await outcome) as Error).toBeInstanceOf(Error);
        expect(fn).toHaveBeenCalledTimes(4);
    });

    // BUG (see report): the 'failed' handler retries every error, so non-retryable errors
    // (404 unknown user) that RetryService deliberately gives up on are re-run 3 more times.
    it.todo('does not re-run jobs that failed with a non-retryable error such as 404');

    it('reports queue stats', async () => {
        const limiter = new RateLimiterService(config);
        // `done` is not asserted: Bottleneck only tracks it with trackDoneStatus (see report).
        await expect(limiter.getStats('chess.com')).resolves.toMatchObject({
            platform: 'chess.com',
            running: 0,
            queued: 0,
        });
    });
});
