import { AxiosError, AxiosHeaders, CanceledError, type AxiosResponse } from 'axios';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('./apiClient', () => ({ apiClient: api }));

import { CoachApiError, EXPLAIN_TIMEOUT_MS, coachService, toCoachApiError } from './coachService';
import { GAME_ID, QUOTA, response } from '../lib/coach/testFixtures';

function httpError(status: number, data: unknown, headers: Record<string, string> = {}) {
    const res = { status, data, headers, statusText: '', config: { headers: new AxiosHeaders() } } as AxiosResponse;
    return new AxiosError('Request failed', 'ERR_BAD_RESPONSE', undefined, undefined, res);
}

describe('coachService', () => {
    beforeEach(() => vi.resetAllMocks());

    it('calls the three coach endpoints with the right paths, body, signal and timeout', async () => {
        const signal = new AbortController().signal;
        api.get.mockResolvedValueOnce({ enabled: true, kinds: ['standard'], quota: QUOTA });
        await expect(coachService.getStatus(signal)).resolves.toMatchObject({ enabled: true });
        expect(api.get).toHaveBeenLastCalledWith('/coach/status', { signal });

        api.get.mockResolvedValueOnce({ gameId: GAME_ID, enabled: true, kinds: [], moments: [] });
        await coachService.getGameExplanations(GAME_ID, signal);
        expect(api.get).toHaveBeenLastCalledWith(`/coach/games/${GAME_ID}/explanations`, { signal });

        api.post.mockResolvedValueOnce(response('generated', 'deeper'));
        await expect(coachService.explainMove(GAME_ID, 3, 'deeper', signal)).resolves.toMatchObject({ status: 'generated' });
        expect(api.post).toHaveBeenLastCalledWith(`/coach/games/${GAME_ID}/moves/3/explanation`, { kind: 'deeper' }, { signal, timeout: EXPLAIN_TIMEOUT_MS });
    });

    it('sends only the kind: no free text reaches the API', async () => {
        api.post.mockResolvedValueOnce(response('cached'));
        await coachService.explainMove(GAME_ID, 3, 'simpler');
        expect(Object.keys(api.post.mock.calls[0][1])).toEqual(['kind']);
    });

    it('turns coach error bodies into CoachApiError', async () => {
        api.post.mockRejectedValueOnce(
            httpError(429, { statusCode: 429, error: 'quota_exceeded', message: 'Daily explanation limit reached', retryAfterSeconds: 3600, resetsAt: QUOTA.resetsAt }),
        );
        const err = await coachService.explainMove(GAME_ID, 3, 'standard').catch((e) => e);
        expect(err).toBeInstanceOf(CoachApiError);
        expect(err).toMatchObject({ code: 'quota_exceeded', status: 429, retryAfterSeconds: 3600, resetsAt: QUOTA.resetsAt });
    });
});

describe('toCoachApiError', () => {
    it('falls back to the Retry-After header', () => {
        expect(toCoachApiError(httpError(503, { error: 'provider_busy' }, { 'retry-after': '12' }))).toMatchObject({ code: 'provider_busy', retryAfterSeconds: 12 });
    });

    it('maps unknown bodies (e.g. validation errors) to unknown with the status', () => {
        expect(toCoachApiError(httpError(400, { statusCode: 400, message: ['bad'], error: 'Bad Request' }))).toMatchObject({ code: 'unknown', status: 400 });
        expect(toCoachApiError(httpError(500, 'Internal Server Error'))).toMatchObject({ code: 'unknown', status: 500 });
    });

    it('maps cancellation, client timeouts and network failures', () => {
        expect(toCoachApiError(new CanceledError())).toMatchObject({ code: 'cancelled' });
        expect(toCoachApiError(new DOMException('aborted', 'AbortError'))).toMatchObject({ code: 'cancelled' });
        expect(toCoachApiError(new AxiosError('timeout', 'ECONNABORTED'))).toMatchObject({ code: 'provider_timeout', status: null });
        expect(toCoachApiError(new AxiosError('Network Error', 'ERR_NETWORK'))).toMatchObject({ code: 'network', status: null });
        expect(toCoachApiError(new Error('boom'))).toMatchObject({ code: 'unknown' });
    });
});
