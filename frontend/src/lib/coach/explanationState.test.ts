import { describe, expect, it, vi } from 'vitest';
import { CoachApiError } from '../../services/coachService';
import {
    INITIAL_EXPLANATION_STATE,
    entryFor,
    explanationKey,
    explanationReducer,
    requestExplanation,
    type ExplanationAction,
    type ExplanationState,
} from './explanationState';
import { describeCoachError } from './coachText';
import { hasCoachContent, loadCoachOverview, withQuota, withQuotaExhausted } from './coachOverview';
import { GAME_ID, QUOTA, explanation, moment, readyOverview, response } from './testFixtures';
import { EXPLANATION_KINDS, type ExplainResponse } from '../../types/coach';

/** Runs requestExplanation against a reducer and records every state it passes through. */
function harness(explainMove: (...args: unknown[]) => Promise<ExplainResponse>) {
    let state: ExplanationState = INITIAL_EXPLANATION_STATE;
    const statuses: string[] = [];
    const dispatch = (action: ExplanationAction) => {
        state = explanationReducer(state, action);
        statuses.push(entryFor(state, 3, 'standard').status);
    };
    const service = { explainMove: vi.fn(explainMove) };
    return {
        service,
        statuses,
        get state() {
            return state;
        },
        run: (opts: Partial<Parameters<typeof requestExplanation>[2]> = {}) =>
            requestExplanation(service, dispatch, { gameId: GAME_ID, moveIndex: 3, kind: 'standard', ...opts }),
    };
}

describe('explanation state', () => {
    it('loading → generated, and reports the new quota', async () => {
        const h = harness(async () => response('generated'));
        const onQuota = vi.fn();
        await expect(h.run({ onQuota })).resolves.toMatchObject({ status: 'generated' });
        expect(h.statuses).toEqual(['loading', 'ready']);
        expect(entryFor(h.state, 3, 'standard')).toMatchObject({ status: 'ready', source: 'generated' });
        expect(onQuota).toHaveBeenCalledWith(expect.objectContaining({ remaining: 27 }));
        expect(h.service.explainMove).toHaveBeenCalledWith(GAME_ID, 3, 'standard', undefined);
    });

    it('a cached result is marked cached and does not touch quota', async () => {
        const h = harness(async () => response('cached'));
        const onQuota = vi.fn();
        await h.run({ onQuota });
        expect(entryFor(h.state, 3, 'standard')).toMatchObject({ status: 'ready', source: 'cached' });
        expect(onQuota).not.toHaveBeenCalled();
    });

    it('errors are kept with their code; retry after an error succeeds', async () => {
        let calls = 0;
        const h = harness(async () => {
            if (++calls === 1) throw new CoachApiError('provider_timeout', { status: 504 });
            return response('generated');
        });
        await expect(h.run()).resolves.toBeNull();
        const failed = entryFor(h.state, 3, 'standard');
        expect(failed).toMatchObject({ status: 'error', error: { code: 'provider_timeout' } });
        expect(describeCoachError((failed as { error: CoachApiError }).error).action).toBe('retry');

        await h.run(); // retry
        expect(h.statuses).toEqual(['loading', 'error', 'loading', 'ready']);
    });

    it('a quota error tells the caller the quota is exhausted', async () => {
        const h = harness(async () => {
            throw new CoachApiError('quota_exceeded', { status: 429, resetsAt: QUOTA.resetsAt });
        });
        const onQuotaExhausted = vi.fn();
        await h.run({ onQuotaExhausted });
        expect(onQuotaExhausted).toHaveBeenCalledWith(QUOTA.resetsAt);
        expect(entryFor(h.state, 3, 'standard').status).toBe('error');
    });

    it('cancelling returns to idle instead of showing an error', async () => {
        const controller = new AbortController();
        const h = harness(
            (_g, _m, _k, signal) =>
                new Promise((_, reject) => (signal as AbortSignal).addEventListener('abort', () => reject(new CoachApiError('cancelled')))),
        );
        const pending = h.run({ signal: controller.signal });
        controller.abort();
        await expect(pending).resolves.toBeNull();
        expect(h.statuses).toEqual(['loading', 'idle']);
    });

    it('a response arriving after abort is dropped', async () => {
        const controller = new AbortController();
        const h = harness(async () => {
            controller.abort();
            return response('generated');
        });
        await h.run({ signal: controller.signal });
        expect(entryFor(h.state, 3, 'standard').status).toBe('idle');
    });

    it('keeps one entry per move and kind', () => {
        let state = explanationReducer(INITIAL_EXPLANATION_STATE, { type: 'start', key: explanationKey(3, 'simpler') });
        state = explanationReducer(state, { type: 'success', key: explanationKey(5, 'deeper'), response: response('cached', 'deeper') });
        expect(entryFor(state, 3, 'simpler').status).toBe('loading');
        expect(entryFor(state, 3, 'standard').status).toBe('idle');
        expect(entryFor(state, 5, 'deeper').status).toBe('ready');
    });

    it('seeds stored explanations without overwriting active entries, and is a no-op when nothing is new', () => {
        const moments = [moment({ explanations: [explanation('standard'), explanation('concept')] })];
        let state = explanationReducer(INITIAL_EXPLANATION_STATE, { type: 'start', key: explanationKey(3, 'standard') });
        state = explanationReducer(state, { type: 'seed', moments });
        expect(entryFor(state, 3, 'standard').status).toBe('loading');
        expect(entryFor(state, 3, 'concept')).toMatchObject({ status: 'ready', source: 'stored' });
        expect(explanationReducer(state, { type: 'seed', moments })).toBe(state);
    });
});

describe('coach overview', () => {
    const service = (list: () => Promise<unknown>, status: () => Promise<unknown> = async () => ({ enabled: true, kinds: [], quota: QUOTA })) => ({
        getStatus: vi.fn(status),
        getGameExplanations: vi.fn(list),
    }) as never;

    it('combines status and moments', async () => {
        const overview = await loadCoachOverview(service(async () => ({ gameId: GAME_ID, enabled: true, kinds: ['standard', 'simpler'], moments: [moment()] })), GAME_ID);
        expect(overview).toMatchObject({ status: 'ready', enabled: true, kinds: ['standard', 'simpler'], quota: QUOTA });
        expect(overview.status === 'ready' && overview.moments.get(3)?.playedSan).toBe('g4');
    });

    it('still works when the status call fails, and reports list errors', async () => {
        const ok = await loadCoachOverview(
            service(async () => ({ gameId: GAME_ID, enabled: false, kinds: [], moments: [] }), async () => { throw new CoachApiError('network'); }),
            GAME_ID,
        );
        expect(ok).toMatchObject({ status: 'ready', enabled: false, quota: null, kinds: EXPLANATION_KINDS });
        const failed = await loadCoachOverview(service(async () => { throw new CoachApiError('not_analysed', { status: 409 }); }), GAME_ID);
        expect(failed).toMatchObject({ status: 'error', error: { code: 'not_analysed' } });
    });

    it('updates the quota after a generation and after a 429', () => {
        const next = withQuota(readyOverview(), { ...QUOTA, remaining: 1 });
        expect(next.status === 'ready' && next.quota?.remaining).toBe(1);
        const exhausted = withQuotaExhausted(readyOverview(), '2026-12-26T00:00:00.000Z');
        expect(exhausted.status === 'ready' && exhausted.quota).toMatchObject({ remaining: 0, used: 30, resetsAt: '2026-12-26T00:00:00.000Z' });
    });

    it('knows which moves have coach content', () => {
        expect(hasCoachContent(readyOverview(), 3)).toBe(true);
        expect(hasCoachContent(readyOverview(), 4)).toBe(false);
        expect(hasCoachContent(readyOverview({ enabled: false }), 3)).toBe(false);
        expect(hasCoachContent(readyOverview({ enabled: false }, [moment({ explanations: [explanation()] })]), 3)).toBe(true);
        expect(hasCoachContent({ status: 'loading' }, 3)).toBe(false);
    });
});

describe('describeCoachError', () => {
    it.each([
        ['provider_timeout', 'retry'],
        ['provider_busy', 'retry'],
        ['generation_in_progress', 'retry'],
        ['explanation_failed', 'retry'],
        ['network', 'retry'],
        ['analysis_changed', 'reload'],
        ['analysis_unusable', 'reanalyse'],
        ['not_analysed', 'reanalyse'],
        ['quota_exceeded', null],
        ['budget_exhausted', null],
        ['coach_unavailable', null],
        ['explanation_refused', null],
    ] as const)('%s → %s', (code, action) => {
        const problem = describeCoachError(new CoachApiError(code, { retryAfterSeconds: 7 }));
        expect(problem.action).toBe(action);
        expect(problem.title).not.toBe('');
    });

    it('mentions the wait the server asked for', () => {
        expect(describeCoachError(new CoachApiError('provider_busy', { retryAfterSeconds: 12 })).message).toContain('12 s');
    });
});
