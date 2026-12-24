import { toCoachApiError, type CoachApiError, type CoachServiceApi } from '../../services/coachService';
import type { CoachMoment, CoachQuota, ExplanationKind } from '../../types/coach';
import { EXPLANATION_KINDS } from '../../types/coach';

/** What the viewer knows about the coach for one game. */
export type CoachOverview =
    | { status: 'loading' }
    | {
          status: 'ready';
          /** New explanations can be generated. Stored ones are shown either way. */
          enabled: boolean;
          kinds: readonly ExplanationKind[];
          /** Keyed by 1-based move index. */
          moments: ReadonlyMap<number, CoachMoment>;
          /** Null if the status call failed; generation still works. */
          quota: CoachQuota | null;
      }
    | { status: 'error'; error: CoachApiError };

/** Load the coach status and the game's moments together. Never throws. */
export async function loadCoachOverview(
    service: Pick<CoachServiceApi, 'getStatus' | 'getGameExplanations'>,
    gameId: string,
    signal?: AbortSignal,
): Promise<CoachOverview> {
    const [status, game] = await Promise.allSettled([service.getStatus(signal), service.getGameExplanations(gameId, signal)]);
    if (game.status === 'rejected') return { status: 'error', error: toCoachApiError(game.reason) };
    const moments = new Map(game.value.moments.map((m) => [m.moveIndex, m] as const));
    const kinds = game.value.kinds?.length ? game.value.kinds.filter((k) => EXPLANATION_KINDS.includes(k)) : EXPLANATION_KINDS;
    return {
        status: 'ready',
        enabled: game.value.enabled,
        kinds,
        moments,
        quota: status.status === 'fulfilled' ? status.value.quota : null,
    };
}

export function withQuota(overview: CoachOverview, quota: CoachQuota): CoachOverview {
    return overview.status === 'ready' ? { ...overview, quota } : overview;
}

/** After a 429: nothing left until the reset time. */
export function withQuotaExhausted(overview: CoachOverview, resetsAt: string | null): CoachOverview {
    if (overview.status !== 'ready' || !overview.quota) return overview;
    const { quota } = overview;
    return { ...overview, quota: { ...quota, used: quota.limit, remaining: 0, resetsAt: resetsAt ?? quota.resetsAt } };
}

/** True when the move has, or can get, an explanation. */
export function hasCoachContent(overview: CoachOverview, moveIndex: number): boolean {
    if (overview.status !== 'ready') return false;
    const moment = overview.moments.get(moveIndex);
    if (!moment) return false;
    return moment.explanations.length > 0 || (overview.enabled && moment.explainable);
}
