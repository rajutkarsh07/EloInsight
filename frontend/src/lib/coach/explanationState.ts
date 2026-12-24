import { CoachApiError, toCoachApiError, type CoachServiceApi } from '../../services/coachService';
import type { CoachMoment, CoachQuota, ExplainResponse, ExplanationKind, ExplanationView } from '../../types/coach';

/**
 * Per-move, per-kind explanation state, kept outside React so it can be
 * tested directly. `useMoveExplanation` is a thin wrapper around it.
 */

/** Where a shown explanation came from: loaded with the game, returned from cache, or newly written. */
export type ExplanationSource = 'stored' | 'cached' | 'generated';

export type ExplanationEntry =
    | { status: 'idle' }
    | { status: 'loading' }
    | { status: 'ready'; explanation: ExplanationView; source: ExplanationSource }
    | { status: 'error'; error: CoachApiError };

export interface ExplanationState {
    entries: Readonly<Record<string, ExplanationEntry>>;
}

export type ExplanationAction =
    | { type: 'seed'; moments: readonly CoachMoment[] }
    | { type: 'start'; key: string }
    | { type: 'success'; key: string; response: ExplainResponse }
    | { type: 'failure'; key: string; error: CoachApiError }
    | { type: 'cancelled'; key: string }
    | { type: 'reset' };

export const IDLE: ExplanationEntry = Object.freeze({ status: 'idle' });
export const INITIAL_EXPLANATION_STATE: ExplanationState = Object.freeze({ entries: {} });

export const explanationKey = (moveIndex: number, kind: ExplanationKind) => `${moveIndex}:${kind}`;

export function entryFor(state: ExplanationState, moveIndex: number, kind: ExplanationKind): ExplanationEntry {
    return state.entries[explanationKey(moveIndex, kind)] ?? IDLE;
}

export function explanationReducer(state: ExplanationState, action: ExplanationAction): ExplanationState {
    switch (action.type) {
        case 'seed': {
            const entries = { ...state.entries };
            let changed = false;
            for (const moment of action.moments) {
                for (const explanation of moment.explanations) {
                    const key = explanationKey(moment.moveIndex, explanation.kind);
                    // Never overwrite something the user is already looking at or waiting for.
                    if ((entries[key] ?? IDLE).status === 'idle') {
                        entries[key] = { status: 'ready', explanation, source: 'stored' };
                        changed = true;
                    }
                }
            }
            return changed ? { entries } : state;
        }
        case 'start':
            return { entries: { ...state.entries, [action.key]: { status: 'loading' } } };
        case 'success':
            return {
                entries: {
                    ...state.entries,
                    [action.key]: { status: 'ready', explanation: action.response.explanation, source: action.response.status },
                },
            };
        case 'failure':
            return { entries: { ...state.entries, [action.key]: { status: 'error', error: action.error } } };
        case 'cancelled': {
            // Only a pending request is reset; a finished one stays.
            if ((state.entries[action.key] ?? IDLE).status !== 'loading') return state;
            return { entries: { ...state.entries, [action.key]: IDLE } };
        }
        case 'reset':
            return INITIAL_EXPLANATION_STATE;
    }
}

export interface RequestExplanationOptions {
    gameId: string;
    moveIndex: number;
    kind: ExplanationKind;
    signal?: AbortSignal;
    onQuota?: (quota: CoachQuota) => void;
    onQuotaExhausted?: (resetsAt: string | null) => void;
}

/**
 * Run one explanation request and report its progress through `dispatch`.
 * Resolves with the response, or null if it failed or was cancelled; never throws.
 */
export async function requestExplanation(
    service: Pick<CoachServiceApi, 'explainMove'>,
    dispatch: (action: ExplanationAction) => void,
    opts: RequestExplanationOptions,
): Promise<ExplainResponse | null> {
    const key = explanationKey(opts.moveIndex, opts.kind);
    dispatch({ type: 'start', key });
    try {
        const response = await service.explainMove(opts.gameId, opts.moveIndex, opts.kind, opts.signal);
        if (opts.signal?.aborted) {
            dispatch({ type: 'cancelled', key });
            return null;
        }
        dispatch({ type: 'success', key, response });
        if (response.quota) opts.onQuota?.(response.quota);
        return response;
    } catch (err) {
        const error = toCoachApiError(err);
        if (error.code === 'cancelled' || opts.signal?.aborted) {
            dispatch({ type: 'cancelled', key });
            return null;
        }
        dispatch({ type: 'failure', key, error });
        if (error.code === 'quota_exceeded') opts.onQuotaExhausted?.(error.resetsAt);
        return null;
    }
}
