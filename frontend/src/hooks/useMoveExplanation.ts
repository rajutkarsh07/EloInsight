import { useCallback, useEffect, useReducer, useRef } from 'react';
import { coachService, type CoachServiceApi } from '../services/coachService';
import {
    INITIAL_EXPLANATION_STATE,
    entryFor,
    explanationKey,
    explanationReducer,
    requestExplanation,
    type ExplanationEntry,
} from '../lib/coach/explanationState';
import type { CoachMoment, CoachQuota, ExplanationKind } from '../types/coach';

export interface UseMoveExplanationOptions {
    gameId: string | undefined;
    /** The move currently shown (1-based). */
    moveIndex: number;
    kind: ExplanationKind;
    /** Moments from the game overview (a stable Map); their stored explanations are shown without a request. */
    moments?: ReadonlyMap<number, CoachMoment>;
    onQuota?: (quota: CoachQuota) => void;
    onQuotaExhausted?: (resetsAt: string | null) => void;
    service?: Pick<CoachServiceApi, 'explainMove'>;
}

export interface MoveExplanationState {
    /** State of the current move and kind: idle, loading, ready (stored / cached / generated) or error. */
    entry: ExplanationEntry;
    isLoading: boolean;
    /** Shown without using quota: loaded with the game or returned from the server cache. */
    isCached: boolean;
    /** Request an explanation (defaults to the current move and kind). Ignored while one is pending. */
    explain: (moveIndex?: number, kind?: ExplanationKind) => void;
    /** Repeat the failed request for the current move and kind. */
    retry: () => void;
    /** Abort the pending request for the current move and kind. */
    cancel: () => void;
    /** State of any move and kind, e.g. to mark Key Moments that already have an explanation. */
    entryOf: (moveIndex: number, kind: ExplanationKind) => ExplanationEntry;
}

/**
 * Explanation state for the Analysis Viewer: one entry per move and kind,
 * so switching moves keeps finished and in-flight explanations. Requests are
 * aborted on unmount or when the game changes.
 */
export function useMoveExplanation({
    gameId,
    moveIndex,
    kind,
    moments,
    onQuota,
    onQuotaExhausted,
    service = coachService,
}: UseMoveExplanationOptions): MoveExplanationState {
    const [state, dispatch] = useReducer(explanationReducer, INITIAL_EXPLANATION_STATE);
    const controllers = useRef(new Map<string, AbortController>());
    const stateRef = useRef(state);
    const callbacks = useRef({ onQuota, onQuotaExhausted });

    useEffect(() => {
        stateRef.current = state;
        callbacks.current = { onQuota, onQuotaExhausted };
    });

    // New game: drop everything and abort what is still running.
    useEffect(() => {
        const pending = controllers.current;
        dispatch({ type: 'reset' });
        return () => {
            for (const c of pending.values()) c.abort();
            pending.clear();
        };
    }, [gameId]);

    useEffect(() => {
        if (moments) dispatch({ type: 'seed', moments: [...moments.values()] });
    }, [moments]);

    const explain = useCallback(
        (targetMove: number = moveIndex, targetKind: ExplanationKind = kind) => {
            if (!gameId || targetMove < 1) return;
            const key = explanationKey(targetMove, targetKind);
            if (controllers.current.has(key)) return;
            const current = entryFor(stateRef.current, targetMove, targetKind).status;
            if (current === 'loading' || current === 'ready') return;
            const controller = new AbortController();
            controllers.current.set(key, controller);
            void requestExplanation(service, dispatch, {
                gameId,
                moveIndex: targetMove,
                kind: targetKind,
                signal: controller.signal,
                onQuota: (q) => callbacks.current.onQuota?.(q),
                onQuotaExhausted: (r) => callbacks.current.onQuotaExhausted?.(r),
            }).finally(() => {
                if (controllers.current.get(key) === controller) controllers.current.delete(key);
            });
        },
        [gameId, moveIndex, kind, service],
    );

    const cancel = useCallback(() => {
        controllers.current.get(explanationKey(moveIndex, kind))?.abort();
    }, [moveIndex, kind]);

    const retry = useCallback(() => explain(moveIndex, kind), [explain, moveIndex, kind]);
    const entryOf = useCallback((m: number, k: ExplanationKind) => entryFor(state, m, k), [state]);

    const entry = entryFor(state, moveIndex, kind);
    return {
        entry,
        isLoading: entry.status === 'loading',
        isCached: entry.status === 'ready' && entry.source !== 'generated',
        explain,
        retry,
        cancel,
        entryOf,
    };
}
