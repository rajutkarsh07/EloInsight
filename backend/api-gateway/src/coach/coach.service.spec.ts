import { Logger } from '@nestjs/common';
import { CoachingContext } from '../analysis/coaching/coaching-context';
import { DisabledLlmProvider } from '../llm/disabled.provider';
import {
    FakeAnalysisLoader,
    FakeLlmProvider,
    G4_EXPLANATION,
    GAME,
    MemoryExplanationRepository,
    MemoryUsageRecorder,
    USER,
    fail,
    reply,
    usage,
} from './__fixtures__/coach-fakes';
import { CoachError } from './coach.errors';
import { CoachService } from './coach.service';
import { CoachTimingError, computeCoachTiming } from './coach-timing';
import { PERSONAL, g4Blunder, makeContext, ng5Mistake, qh4Mate } from './domain/__fixtures__/contexts';
import { CircuitBreakers } from './infra/circuit-breaker';
import { COACH_CONFIG_DEFAULTS, CoachConfig } from './infra/coach.config';
import { CoachLimits } from './infra/coach-limits.service';
import { DedupLock } from './infra/dedup-lock';
import { MemoryCoachStore } from './infra/memory-coach-store';

const G4 = 3; // 2. g4?? in the fixture game
const QH4 = 4;

function setup(opts: { provider?: FakeLlmProvider | DisabledLlmProvider; config?: Partial<CoachConfig>; context?: CoachingContext | null } = {}) {
    const provider = opts.provider ?? new FakeLlmProvider();
    const config: CoachConfig = { ...COACH_CONFIG_DEFAULTS, userDailyLimit: 5, lockPollMs: 5, lockWaitMs: 2_000, ...opts.config };
    const store = new MemoryCoachStore();
    const repo = new MemoryExplanationRepository();
    const usageRec = new MemoryUsageRecorder();
    const loader = new FakeAnalysisLoader(opts.context === undefined ? makeContext([g4Blunder(), qh4Mate(), ng5Mistake()]) : opts.context);
    const limits = new CoachLimits(store, usageRec.asRecorder(), config);
    const locks = new DedupLock(store, config);
    locks.sleep = (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5)));
    const breakers = new CircuitBreakers(store, config);
    const service = new CoachService(provider, loader.asLoader(), repo.asRepository(), usageRec.asRecorder(), limits, locks, breakers, config);
    const explain = (moveIndex = G4, extra: Partial<Parameters<CoachService['explain']>[0]> = {}) =>
        service.explain({ userId: USER, gameId: GAME, moveIndex, kind: 'standard', ...extra });
    const quotaUsed = async () => (await limits.userUsage(USER)).used;
    return { service, provider, repo, usage: usageRec, limits, store, breakers, loader, explain, quotaUsed };
}

async function coachError(p: Promise<unknown>): Promise<CoachError> {
    try {
        await p;
    } catch (err) {
        expect(err).toBeInstanceOf(CoachError);
        return err as CoachError;
    }
    throw new Error('expected a CoachError');
}

describe('CoachService', () => {
    beforeAll(() => {
        jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
        jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    });
    afterAll(() => jest.restoreAllMocks());

    describe('generation and caching', () => {
        it('generates, stores and accounts for a new explanation', async () => {
            const t = setup();
            (t.provider as FakeLlmProvider).script(reply(G4_EXPLANATION));
            const result = await t.explain();

            expect(result).toMatchObject({
                status: 'generated',
                moveIndex: G4,
                explanation: { kind: 'standard', content: G4_EXPLANATION },
                quota: { used: 1, limit: 5, remaining: 4 },
            });
            expect(t.repo.rows.size).toBe(1);
            const [row] = [...t.repo.rows.values()];
            expect(row).toMatchObject({ positionAnalysisId: `pos-${G4}`, kind: 'standard', provider: 'fake', model: 'fake-model', promptId: 'move-explanation' });

            expect(t.usage.rows).toHaveLength(1);
            expect(t.usage.rows[0]).toMatchObject({
                userId: USER,
                positionAnalysisId: `pos-${G4}`,
                feature: 'move_explanation',
                outcome: 'success',
                attempts: 1,
                model: 'fake-model',
                requestedModel: 'fake-model',
                fallbackUsed: false,
                inputTokens: 400,
                outputTokens: 120,
                costMicroUsd: 1_000,
            });
            // Budget settled from the estimate down to actual usage.
            await expect(t.store.get(CoachLimits.tokenBudgetKey(new Date()))).resolves.toBe('520');
            await expect(t.quotaUsed()).resolves.toBe(1);
        });

        it('returns a cached explanation without calling the provider or using quota', async () => {
            const t = setup();
            (t.provider as FakeLlmProvider).script(reply(G4_EXPLANATION));
            await t.explain();
            const again = await t.explain();
            expect(again).toMatchObject({ status: 'cached', explanation: { content: G4_EXPLANATION } });
            expect(again.quota).toBeUndefined();
            expect((t.provider as FakeLlmProvider).requests).toHaveLength(1);
            expect(t.usage.rows).toHaveLength(1);
            await expect(t.quotaUsed()).resolves.toBe(1);
        });

        it('serves the cache even when the quota is used up', async () => {
            const t = setup({ config: { userDailyLimit: 1 } });
            (t.provider as FakeLlmProvider).script(reply(G4_EXPLANATION));
            await t.explain(G4);
            await expect(coachError(t.explain(QH4))).resolves.toMatchObject({ code: 'quota_exceeded' });
            await expect(t.explain(G4)).resolves.toMatchObject({ status: 'cached' });
        });

        it('caches each kind separately', async () => {
            const t = setup();
            (t.provider as FakeLlmProvider).script(reply(G4_EXPLANATION), reply({ ...G4_EXPLANATION, summary: 'Simpler words.' }));
            await t.explain(G4, { kind: 'standard' });
            await expect(t.explain(G4, { kind: 'simpler' })).resolves.toMatchObject({ status: 'generated', explanation: { kind: 'simpler' } });
            expect(t.repo.rows.size).toBe(2);
        });

        it('concurrent identical requests share one provider call', async () => {
            const t = setup();
            let release!: () => void;
            const gate = new Promise<void>((r) => (release = r));
            (t.provider as FakeLlmProvider).script(async (req, call) => {
                await gate;
                return reply(G4_EXPLANATION)(req, call);
            });
            const all = Promise.all([t.explain(), t.explain(), t.explain()]);
            setTimeout(release, 30);
            const results = await all;
            expect(results.map((r) => r.status).sort()).toEqual(['cached', 'cached', 'generated']);
            expect((t.provider as FakeLlmProvider).requests).toHaveLength(1);
            await expect(t.quotaUsed()).resolves.toBe(1);
        });

        it('records the model that actually answered when a fallback ran', async () => {
            const t = setup();
            (t.provider as FakeLlmProvider).script(reply(G4_EXPLANATION, { servedModel: 'fallback-model', fallbackUsed: true, costMicroUsd: null }));
            await t.explain();
            expect(t.usage.rows[0]).toMatchObject({ model: 'fallback-model', requestedModel: 'fake-model', fallbackUsed: true, costMicroUsd: 0 });
            expect([...t.repo.rows.values()][0].model).toBe('fallback-model');
        });
    });

    describe('what reaches the provider', () => {
        it('sends only Stockfish-derived facts: no names, ids, opening or PGN data', async () => {
            const t = setup();
            (t.provider as FakeLlmProvider).script(reply(G4_EXPLANATION));
            await t.explain();
            const [req] = (t.provider as FakeLlmProvider).requests;
            const sent = `${req.system}\n${req.user}`;
            for (const secret of [PERSONAL.white, PERSONAL.black, PERSONAL.gameId, PERSONAL.opening, USER, GAME, `pos-${G4}`]) {
                expect(sent).not.toContain(secret);
            }
            expect(sent).not.toMatch(/\[(Event|Site|White|Black|Date)\s"/);
            expect(sent).toContain('"fenBefore"');
            expect(req.output.name).toBe('move_explanation');
        });

        it('keeps each call inside the lock budget and passes the caller’s abort signal', async () => {
            const t = setup({ config: { lockTtlMs: 45_000 } });
            (t.provider as FakeLlmProvider).script(reply(G4_EXPLANATION));
            const signal = new AbortController().signal;
            await t.explain(G4, { signal });
            const [req] = (t.provider as FakeLlmProvider).requests;
            expect(req.signal).toBe(signal);
            expect(req.timeoutMs).toBeLessThanOrEqual(t.service.timing.attemptTimeoutMs);
            expect(t.service.timing.maxAttempts * t.service.timing.attemptTimeoutMs + t.service.timing.overheadMs).toBeLessThanOrEqual(45_000);
            expect(req.maxOutputTokens).toBe(1_000);
        });
    });

    describe('validation retry', () => {
        it('retries once with a schema correction, then succeeds (one usage row, summed tokens)', async () => {
            const t = setup();
            (t.provider as FakeLlmProvider).script(reply({ summary: 'missing fields' }), reply(G4_EXPLANATION));
            await expect(t.explain()).resolves.toMatchObject({ status: 'generated' });
            const reqs = (t.provider as FakeLlmProvider).requests;
            expect(reqs).toHaveLength(2);
            expect(reqs[1].user).toContain('did not match the required JSON schema');
            expect(reqs[1].user.startsWith(reqs[0].user)).toBe(true);
            expect(t.usage.rows).toHaveLength(1);
            expect(t.usage.rows[0]).toMatchObject({ outcome: 'success', attempts: 2, inputTokens: 500, outputTokens: 170 });
        });

        it('retries once with a grounding correction, then succeeds', async () => {
            const t = setup();
            const ungrounded = { ...G4_EXPLANATION, whatWasMissed: 'Black wins with Bb4 and a +3.2 advantage.', referencedMoves: ['Bb4'] };
            (t.provider as FakeLlmProvider).script(reply(ungrounded), reply(G4_EXPLANATION));
            await expect(t.explain()).resolves.toMatchObject({ status: 'generated' });
            expect((t.provider as FakeLlmProvider).requests[1].user).toContain('"Bb4"');
        });

        it('gives up after the retry: 502, quota used (the model answered), nothing stored', async () => {
            const t = setup();
            const ungrounded = { ...G4_EXPLANATION, referencedMoves: ['Bb4'] };
            (t.provider as FakeLlmProvider).script(reply(ungrounded), reply(ungrounded));
            await expect(coachError(t.explain())).resolves.toMatchObject({ code: 'explanation_failed' });
            expect((t.provider as FakeLlmProvider).requests).toHaveLength(2);
            expect(t.repo.rows.size).toBe(0);
            expect(t.usage.rows[0]).toMatchObject({ outcome: 'ungrounded', attempts: 2, errorCode: 'ungrounded:unknown_move' });
            await expect(t.quotaUsed()).resolves.toBe(1);
        });

        it('does not retry a refusal, truncation or provider error', async () => {
            for (const category of ['refused', 'truncated', 'timeout'] as const) {
                const t = setup();
                (t.provider as FakeLlmProvider).script(fail(category, { usage: usage(10, 5) }));
                await coachError(t.explain());
                expect((t.provider as FakeLlmProvider).requests).toHaveLength(1);
            }
        });
    });

    describe('errors and HTTP mapping', () => {
        it.each([
            ['refused', 'explanation_refused', 422, 'refused', 1],
            ['truncated', 'explanation_failed', 502, 'truncated', 1],
            ['timeout', 'provider_timeout', 504, 'timeout', 0],
            ['cancelled', 'cancelled', 499, 'timeout', 0],
            ['rate_limited', 'provider_busy', 503, 'rate_limited', 0],
            ['overloaded', 'provider_busy', 503, 'rate_limited', 0],
            ['connection', 'provider_busy', 503, 'provider_error', 0],
            ['authentication', 'coach_unavailable', 503, 'provider_error', 0],
            ['spend_limit', 'coach_unavailable', 503, 'rate_limited', 0],
            ['invalid_request', 'coach_unavailable', 503, 'provider_error', 0],
        ] as const)('provider %s → %s (%i); outcome %s; quota used %i', async (category, code, status, outcome, quota) => {
            const t = setup();
            (t.provider as FakeLlmProvider).script(fail(category, { refusalCategory: category === 'refused' ? 'cyber' : undefined, retryAfterMs: 4_000 }));
            const err = await coachError(t.explain());
            expect(err.code).toBe(code);
            expect(err.getStatus()).toBe(status);
            expect(t.usage.rows[0]).toMatchObject({ outcome });
            await expect(t.quotaUsed()).resolves.toBe(quota);
            if (category === 'refused') expect(t.usage.rows[0].errorCode).toBe('refused:cyber');
            if (category === 'rate_limited') expect(err.retryAfterSeconds).toBe(4);
            // No provider text in the response body.
            expect(JSON.stringify(err.getResponse())).not.toMatch(/fake request failed/);
        });

        it('maps game and move problems before touching the provider', async () => {
            const t = setup();
            await expect(coachError(t.service.explain({ userId: 'someone-else', gameId: GAME, moveIndex: G4, kind: 'standard' }))).resolves.toMatchObject({
                code: 'game_not_found',
            });
            await expect(coachError(t.explain(1))).resolves.toMatchObject({ code: 'move_not_explainable' });
            await expect(coachError(t.explain(0))).resolves.toMatchObject({ code: 'invalid_request' });
            await expect(coachError(t.explain(G4, { kind: 'poem' as any }))).resolves.toMatchObject({ code: 'invalid_request' });
            expect((t.provider as FakeLlmProvider).requests).toHaveLength(0);
            await expect(t.quotaUsed()).resolves.toBe(0);

            const notAnalysed = setup({ context: null });
            await expect(coachError(notAnalysed.explain())).resolves.toMatchObject({ code: 'not_analysed' });
        });

        it('rejects a moment whose stored analysis is unusable (422)', async () => {
            const broken = { ...g4Blunder(), fenBefore: null };
            const t = setup({ context: makeContext([broken]) });
            const err = await coachError(t.explain());
            expect(err).toMatchObject({ code: 'analysis_unusable' });
            expect(err.getStatus()).toBe(422);
        });

        it('is unavailable (503) when the provider is disabled, without loading anything', async () => {
            const t = setup({ provider: new DisabledLlmProvider() });
            await expect(coachError(t.explain())).resolves.toMatchObject({ code: 'coach_unavailable' });
            expect(t.loader.calls).toBe(0);
        });

        it('reports analysis_changed (409) when the position was deleted during generation', async () => {
            const t = setup();
            (t.provider as FakeLlmProvider).script(async (req, call) => {
                t.repo.deletedPositions.add(`pos-${G4}`); // re-analysed meanwhile
                return reply(G4_EXPLANATION)(req, call);
            });
            const err = await coachError(t.explain());
            expect(err.code).toBe('analysis_changed');
            expect(err.getStatus()).toBe(409);
            expect(t.usage.rows[0].outcome).toBe('success'); // the tokens were still spent
        });
    });

    describe('limits', () => {
        it('enforces the daily quota with 429 and a reset time', async () => {
            const t = setup({ config: { userDailyLimit: 1 } });
            (t.provider as FakeLlmProvider).script(reply(G4_EXPLANATION));
            await t.explain(G4);
            const err = await coachError(t.explain(QH4));
            expect(err).toMatchObject({ code: 'quota_exceeded' });
            expect(err.getStatus()).toBe(429);
            expect((err.getResponse() as any).resetsAt).toMatch(/T00:00:00.000Z$/);
            expect(err.retryAfterSeconds).toBeGreaterThan(0);
            expect((t.provider as FakeLlmProvider).requests).toHaveLength(1);
        });

        it('refuses when the global token budget is exhausted, and refunds the quota', async () => {
            const t = setup({ config: { globalDailyTokenBudget: 100 } });
            const err = await coachError(t.explain());
            expect(err).toMatchObject({ code: 'budget_exhausted' });
            expect(err.getStatus()).toBe(503);
            await expect(t.quotaUsed()).resolves.toBe(0);
            expect((t.provider as FakeLlmProvider).requests).toHaveLength(0);
        });

        it('opens the circuit after repeated provider failures and stops calling the provider', async () => {
            const t = setup({ config: { circuitFailureThreshold: 2, circuitCooldownMs: 60_000 } });
            (t.provider as FakeLlmProvider).script(fail('overloaded'), fail('overloaded'));
            await coachError(t.explain(G4));
            await coachError(t.explain(G4));
            const err = await coachError(t.explain(G4));
            expect(err).toMatchObject({ code: 'provider_busy' });
            expect(err.retryAfterSeconds).toBeGreaterThan(0);
            expect((t.provider as FakeLlmProvider).requests).toHaveLength(2);
            await expect(t.quotaUsed()).resolves.toBe(0);
        });

        it('content failures do not trip the circuit', async () => {
            const t = setup({ config: { circuitFailureThreshold: 1 } });
            (t.provider as FakeLlmProvider).script(fail('refused'), reply(G4_EXPLANATION));
            await coachError(t.explain(G4));
            await expect(t.breakers.for('fake').check()).resolves.toEqual({ status: 'closed' });
            await expect(t.explain(G4)).resolves.toMatchObject({ status: 'generated' });
        });

        it('cancellation does not count as a provider failure', async () => {
            const t = setup({ config: { circuitFailureThreshold: 1 } });
            (t.provider as FakeLlmProvider).script(fail('cancelled'));
            await coachError(t.explain());
            await expect(t.breakers.for('fake').check()).resolves.toEqual({ status: 'closed' });
        });
    });

    describe('listing and status', () => {
        it('lists moments with their current explanations, without generating', async () => {
            const t = setup();
            (t.provider as FakeLlmProvider).script(reply(G4_EXPLANATION));
            await t.explain(G4);
            const list = await t.service.listForGame(USER, GAME);
            expect(list).toMatchObject({ gameId: GAME, enabled: true });
            const byIndex = Object.fromEntries(list.moments.map((m) => [m.moveIndex, m]));
            expect(byIndex[G4]).toMatchObject({ playedSan: 'g4', classification: 'blunder', side: 'white', explainable: true });
            expect(byIndex[G4].explanations).toEqual([{ kind: 'standard', content: G4_EXPLANATION, createdAt: '2026-12-24T12:00:00.000Z' }]);
            expect(byIndex[QH4].explanations).toEqual([]);
            expect((t.provider as FakeLlmProvider).requests).toHaveLength(1);
            expect(JSON.stringify(list)).not.toContain(PERSONAL.white);
        });

        it('still lists stored explanations while the provider is disabled', async () => {
            const t = setup();
            (t.provider as FakeLlmProvider).script(reply(G4_EXPLANATION));
            await t.explain(G4);
            const off = new CoachService(new DisabledLlmProvider(), t.loader.asLoader(), t.repo.asRepository(), t.usage.asRecorder(), t.limits, new DedupLock(t.store, COACH_CONFIG_DEFAULTS), t.breakers, COACH_CONFIG_DEFAULTS);
            const list = await off.listForGame(USER, GAME);
            expect(list.enabled).toBe(false);
            expect(list.moments.find((m) => m.moveIndex === G4)!.explanations).toHaveLength(1);
        });

        it('hides explanations made for different facts (e.g. after re-analysis)', async () => {
            const t = setup();
            (t.provider as FakeLlmProvider).script(reply(G4_EXPLANATION));
            await t.explain(G4);
            for (const row of t.repo.rows.values()) row.factsHash = 'f'.repeat(64);
            for (const row of [...t.repo.rows.values()]) {
                t.repo.rows.delete(row.cacheKey);
                t.repo.rows.set(`${row.cacheKey}-stale`, { ...row, cacheKey: `${row.cacheKey}-stale` });
            }
            const list = await t.service.listForGame(USER, GAME);
            expect(list.moments.find((m) => m.moveIndex === G4)!.explanations).toEqual([]);
        });

        it('flags moments that cannot be explained', async () => {
            const t = setup({ context: makeContext([{ ...g4Blunder(), fenBefore: null }]) });
            const list = await t.service.listForGame(USER, GAME);
            expect(list.moments[0]).toMatchObject({ explainable: false, reason: 'analysis_unusable' });
        });

        it('reports status with quota, without reserving', async () => {
            const t = setup();
            await expect(t.service.status(USER)).resolves.toMatchObject({ enabled: true, quota: { used: 0, limit: 5, remaining: 5 } });
            await expect(t.store.get(CoachLimits.userQuotaKey(USER, new Date()))).resolves.toBeNull();
        });
    });
});

describe('coach timing', () => {
    it('keeps every provider call and the lock overhead inside the lock TTL', () => {
        for (const [ttl, llm] of [[45_000, 30_000], [45_000, 5_000], [20_000, 60_000], [120_000, 30_000]]) {
            const t = computeCoachTiming(ttl, llm);
            expect(t.maxAttempts * t.attemptTimeoutMs + t.overheadMs).toBeLessThanOrEqual(ttl);
            expect(t.attemptTimeoutMs).toBeLessThanOrEqual(llm);
        }
        expect(computeCoachTiming(45_000, 30_000)).toMatchObject({ attemptTimeoutMs: 20_000, overheadMs: 5_000 });
    });

    it('refuses a lock TTL too short for a safe generation', () => {
        expect(() => computeCoachTiming(8_000, 30_000)).toThrow(CoachTimingError);
    });

    it('accepts a short provider timeout and a provider without one', () => {
        expect(computeCoachTiming(45_000, 1_000).attemptTimeoutMs).toBe(1_000);
        expect(computeCoachTiming(45_000, 0).attemptTimeoutMs).toBe(20_000);
    });

    it('the default (disabled) provider starts with the default lock TTL', () => {
        expect(() => setup({ provider: new DisabledLlmProvider() })).not.toThrow();
    });

    it('CoachService will not start with an unsafe configuration', () => {
        expect(() => setup({ config: { lockTtlMs: 6_000 } })).toThrow(CoachTimingError);
    });
});
