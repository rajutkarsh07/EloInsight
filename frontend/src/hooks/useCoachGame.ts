import { useCallback, useEffect, useState } from 'react';
import { coachService, type CoachServiceApi } from '../services/coachService';
import { loadCoachOverview, withQuota, withQuotaExhausted, type CoachOverview } from '../lib/coach/coachOverview';
import type { CoachQuota } from '../types/coach';

const LOADING: CoachOverview = { status: 'loading' };

/** Coach status, quota and the game's coaching moments (with stored explanations). */
export function useCoachGame(gameId: string | undefined, service: Pick<CoachServiceApi, 'getStatus' | 'getGameExplanations'> = coachService) {
    // Tagged with the game it belongs to, so a new game reads as loading without a reset in the effect.
    const [loaded, setLoaded] = useState<{ gameId: string; overview: CoachOverview } | null>(null);

    useEffect(() => {
        if (!gameId) return;
        const controller = new AbortController();
        loadCoachOverview(service, gameId, controller.signal).then((overview) => {
            if (!controller.signal.aborted) setLoaded({ gameId, overview });
        });
        return () => controller.abort();
    }, [gameId, service]);

    const applyQuota = useCallback(
        (quota: CoachQuota) => setLoaded((s) => (s ? { ...s, overview: withQuota(s.overview, quota) } : s)),
        [],
    );
    const markQuotaExhausted = useCallback(
        (resetsAt: string | null) => setLoaded((s) => (s ? { ...s, overview: withQuotaExhausted(s.overview, resetsAt) } : s)),
        [],
    );

    const overview = loaded && loaded.gameId === gameId ? loaded.overview : LOADING;
    return { overview, applyQuota, markQuotaExhausted };
}
