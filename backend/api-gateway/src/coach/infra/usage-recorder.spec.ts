import { Logger } from '@nestjs/common';
import { AiRequestEntry, budgetTokens, QUOTA_COUNTED_OUTCOMES, UsageRecorder } from './usage-recorder';

function makeRecorder() {
    const aiRequest = { create: jest.fn(async () => ({})), count: jest.fn(), aggregate: jest.fn() };
    return { recorder: new UsageRecorder({ aiRequest } as any), aiRequest };
}

const ENTRY: AiRequestEntry = {
    userId: 'u1',
    positionAnalysisId: 'p1',
    feature: 'move_explanation',
    kind: 'standard',
    provider: 'anthropic',
    model: 'claude-opus-5-5',
    promptId: 'move-explanation',
    promptVersion: 1,
    cacheKey: 'coach:expl:v1:abc',
    outcome: 'success',
    inputTokens: 900,
    outputTokens: 200,
    cacheReadTokens: 50,
    cacheWriteTokens: 10,
    costMicroUsd: 7_800,
    latencyMs: 1_234,
};

describe('UsageRecorder', () => {
    let error: jest.SpyInstance;
    beforeEach(() => {
        error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    });
    afterEach(() => error.mockRestore());

    it('records one row with counts and codes only', async () => {
        const { recorder, aiRequest } = makeRecorder();
        await expect(recorder.record(ENTRY)).resolves.toEqual({ status: 'recorded' });
        expect(aiRequest.create).toHaveBeenCalledWith({
            data: {
                userId: 'u1',
                positionAnalysisId: 'p1',
                feature: 'move_explanation',
                kind: 'standard',
                provider: 'anthropic',
                model: 'claude-opus-5-5',
                requestedModel: null,
                fallbackUsed: false,
                promptId: 'move-explanation',
                promptVersion: 1,
                cacheKey: 'coach:expl:v1:abc',
                outcome: 'success',
                errorCode: null,
                attempts: 1,
                inputTokens: 900,
                outputTokens: 200,
                cacheReadTokens: 50,
                cacheWriteTokens: 10,
                costMicroUsd: 7_800,
                latencyMs: 1_234,
            },
        });
    });

    it('clamps numbers and truncates strings to the column sizes', async () => {
        const { recorder, aiRequest } = makeRecorder();
        await recorder.record({
            ...ENTRY,
            userId: null,
            positionAnalysisId: undefined,
            outcome: 'provider_error',
            errorCode: 'E'.repeat(200),
            model: 'm'.repeat(200),
            inputTokens: -5,
            outputTokens: Number.NaN,
            latencyMs: 3.6,
            costMicroUsd: 1e12,
            attempts: 0,
        });
        const data = (aiRequest.create.mock.calls[0] as any)[0].data;
        expect(data).toMatchObject({
            userId: null,
            positionAnalysisId: null,
            errorCode: 'E'.repeat(60),
            model: 'm'.repeat(80),
            inputTokens: 0,
            outputTokens: 0,
            latencyMs: 4,
            costMicroUsd: 2_147_483_647,
            attempts: 1,
        });
    });

    it('records the requested model and whether a fallback answered', async () => {
        const { recorder, aiRequest } = makeRecorder();
        await recorder.record({ ...ENTRY, model: 'claude-opus-4-8', requestedModel: 'claude-opus-5-5', fallbackUsed: true });
        expect((aiRequest.create.mock.calls[0] as any)[0].data).toMatchObject({
            model: 'claude-opus-4-8',
            requestedModel: 'claude-opus-5-5',
            fallbackUsed: true,
        });
    });

    it('never throws on a database failure; it logs and reports failed', async () => {
        const { recorder, aiRequest } = makeRecorder();
        aiRequest.create.mockRejectedValueOnce(new Error('db down'));
        await expect(recorder.record(ENTRY)).resolves.toEqual({ status: 'failed' });
        expect(error).toHaveBeenCalledWith(expect.stringContaining('db down'));
    });

    it('rejects an unknown outcome (programming error)', async () => {
        const { recorder, aiRequest } = makeRecorder();
        await expect(recorder.record({ ...ENTRY, outcome: 'weird' as any })).rejects.toThrow(RangeError);
        expect(aiRequest.create).not.toHaveBeenCalled();
    });

    it('counts only quota-relevant outcomes for the user since the day start', async () => {
        const { recorder, aiRequest } = makeRecorder();
        aiRequest.count.mockResolvedValue(4);
        const since = new Date('2026-12-24T00:00:00Z');
        await expect(recorder.countUserGenerationsSince('u1', since)).resolves.toBe(4);
        expect(aiRequest.count).toHaveBeenCalledWith({
            where: { userId: 'u1', feature: 'move_explanation', createdAt: { gte: since }, outcome: { in: [...QUOTA_COUNTED_OUTCOMES] } },
        });
        expect(QUOTA_COUNTED_OUTCOMES).not.toContain('timeout');
        expect(QUOTA_COUNTED_OUTCOMES).not.toContain('provider_error');
        expect(QUOTA_COUNTED_OUTCOMES).not.toContain('rate_limited');
    });

    it('sums every token class for the global budget, treating nulls as zero', async () => {
        const { recorder, aiRequest } = makeRecorder();
        aiRequest.aggregate.mockResolvedValue({
            _sum: { inputTokens: 2_000_000_000, outputTokens: 500_000_000, cacheReadTokens: null, cacheWriteTokens: 7 },
        });
        await expect(recorder.sumBudgetTokensSince(new Date())).resolves.toBe(2_500_000_007);
        expect(budgetTokens(ENTRY)).toBe(1_160);
        expect(budgetTokens({})).toBe(0);
    });
});
