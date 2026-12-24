import type { ReactNode } from 'react';
import { Loader2, Sparkles, X } from 'lucide-react';
import { cn } from '../../lib/utils';
import { KIND_LABELS, describeCoachError, formatResetTime, type CoachProblem, type CoachProblemAction } from '../../lib/coach/coachText';
import type { CoachOverview } from '../../lib/coach/coachOverview';
import type { ExplanationEntry } from '../../lib/coach/explanationState';
import { CoachApiError } from '../../services/coachService';
import type { ExplanationKind } from '../../types/coach';
import CoachUnavailable from './CoachUnavailable';
import ExplanationCard, { type EngineFacts } from './ExplanationCard';

export interface AiCoachPanelProps {
    overview: CoachOverview;
    /** Current move (1-based); 0 is the starting position. */
    moveIndex: number;
    kind: ExplanationKind;
    onKindChange: (kind: ExplanationKind) => void;
    /** Explanation state of the current move and kind. */
    entry: ExplanationEntry;
    /** State of another kind of the current move (to mark kinds that already have one). */
    entryOfKind: (kind: ExplanationKind) => ExplanationEntry;
    onExplain: () => void;
    onRetry: () => void;
    onCancel: () => void;
    /** Played / best / evaluation of the current move, from the Stockfish analysis. */
    facts: EngineFacts | null;
    onReload?: () => void;
    onReanalyse?: () => void;
}

/** The coach is off; mention saved explanations only when there are some to show. */
const disabledProblem = (hasSaved: boolean): CoachProblem => ({
    title: 'AI coach is off',
    message: `New AI explanations are not available right now.${hasSaved ? ' Saved explanations are still shown.' : ''}`,
    action: null,
    retryAfterSeconds: null,
    tone: 'notice',
});

const Shell = ({ children, quota }: { children: ReactNode; quota?: ReactNode }) => (
    <section
        aria-labelledby="ai-coach-heading"
        className="bg-gradient-to-br from-zinc-900/80 to-zinc-800/50 rounded-xl p-4 border border-zinc-700/50 backdrop-blur-sm"
    >
        <div className="flex items-center justify-between gap-2 mb-3">
            <h3 id="ai-coach-heading" className="text-sm font-semibold text-zinc-300 flex items-center gap-2">
                <Sparkles className="h-4 w-4 text-violet-400" aria-hidden="true" />
                AI Coach
                <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-violet-500/15 text-violet-300 border border-violet-500/30">
                    AI-generated
                </span>
            </h3>
            {quota}
        </div>
        {children}
    </section>
);

/** Explanation of the current key moment, beneath the Current Move Card. Not a chat: one explanation per move and style. */
const AiCoachPanel = ({
    overview,
    moveIndex,
    kind,
    onKindChange,
    entry,
    entryOfKind,
    onExplain,
    onRetry,
    onCancel,
    facts,
    onReload,
    onReanalyse,
}: AiCoachPanelProps) => {
    const handleAction = (action: Exclude<CoachProblemAction, null>) => {
        if (action === 'retry') onRetry();
        else if (action === 'reload') onReload?.();
        else onReanalyse?.();
    };

    if (overview.status === 'loading') {
        return (
            <Shell>
                <p className="flex items-center gap-2 text-xs text-zinc-500" role="status">
                    <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                    Loading AI coach…
                </p>
            </Shell>
        );
    }

    if (overview.status === 'error') {
        // A game we cannot see has nothing to coach; a cancelled load is not an error; a plain 404
        // (no coach error code) means the API has no coach endpoints, so the feature is simply absent.
        const { code, status } = overview.error;
        if (code === 'game_not_found' || code === 'cancelled' || (code === 'unknown' && status === 404)) return null;
        const problem = describeCoachError(overview.error);
        return (
            <Shell>
                <CoachUnavailable problem={{ ...problem, action: problem.action === 'retry' ? 'reload' : problem.action }} onAction={handleAction} />
            </Shell>
        );
    }

    const moment = moveIndex > 0 ? overview.moments.get(moveIndex) : undefined;
    const quota = overview.quota;
    const quotaLabel =
        overview.enabled && quota ? (
            <span className="text-[11px] text-zinc-500" title={`Resets at ${formatResetTime(quota.resetsAt) ?? 'midnight UTC'}`}>
                {quota.remaining}/{quota.limit} left today
            </span>
        ) : undefined;

    if (!moment) {
        // Moments the user can open an explanation for: stored ones, plus new ones while the coach is on.
        const count = [...overview.moments.values()].filter((m) => m.explanations.length > 0 || (overview.enabled && m.explainable)).length;
        if (!overview.enabled && count === 0) {
            return (
                <Shell>
                    <CoachUnavailable problem={disabledProblem(false)} />
                </Shell>
            );
        }
        return (
            <Shell quota={quotaLabel}>
                <p className="text-xs text-zinc-500">
                    {count > 0
                        ? `AI explanations are available for this game's key moments (${count}). Select one in Key Moments or the move list.`
                        : 'This game has no key moments to explain.'}
                </p>
            </Shell>
        );
    }

    // Nothing stored and nothing can be generated: no style choice to offer.
    if (!overview.enabled && moment.explanations.length === 0) {
        return (
            <Shell>
                <CoachUnavailable problem={disabledProblem(false)} />
            </Shell>
        );
    }

    if (!moment.explainable && moment.explanations.length === 0) {
        return (
            <Shell quota={quotaLabel}>
                <CoachUnavailable problem={describeCoachError(new CoachApiError('analysis_unusable'))} onAction={handleAction} />
            </Shell>
        );
    }

    const kinds = overview.kinds;
    const outOfQuota = !!quota && quota.remaining <= 0;

    let body: ReactNode;
    if (entry.status === 'ready') {
        body = <ExplanationCard explanation={entry.explanation} source={entry.source} facts={facts} />;
    } else if (entry.status === 'loading') {
        body = (
            <div className="flex items-center justify-between gap-3 bg-zinc-800/50 rounded-lg p-3 border border-zinc-700/30">
                <span className="flex items-center gap-2 text-sm text-zinc-300">
                    <Loader2 className="h-4 w-4 animate-spin text-violet-400" aria-hidden="true" />
                    Writing an explanation from the engine analysis…
                </span>
                <button
                    type="button"
                    onClick={onCancel}
                    aria-label="Cancel explanation"
                    className="p-1 rounded text-zinc-500 hover:text-zinc-300 hover:bg-zinc-700/50 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/60"
                >
                    <X className="h-4 w-4" aria-hidden="true" />
                </button>
            </div>
        );
    } else if (entry.status === 'error') {
        body = <CoachUnavailable problem={describeCoachError(entry.error)} onAction={handleAction} />;
    } else if (!overview.enabled || !moment.explainable) {
        body = <CoachUnavailable problem={overview.enabled ? describeCoachError(new CoachApiError('analysis_unusable')) : disabledProblem(true)} onAction={handleAction} />;
    } else if (outOfQuota) {
        body = (
            <CoachUnavailable
                problem={describeCoachError(new CoachApiError('quota_exceeded', { resetsAt: quota?.resetsAt ?? null }))}
                onAction={handleAction}
            />
        );
    } else {
        body = (
            <button
                type="button"
                onClick={onExplain}
                className="w-full flex items-center justify-center gap-2 px-3 py-2 rounded-lg text-sm font-medium
                           bg-violet-500/20 text-violet-200 hover:bg-violet-500/30 border border-violet-500/30 transition-all
                           focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/60"
            >
                <Sparkles className="h-4 w-4" aria-hidden="true" />
                Explain {moment.playedSan} ({KIND_LABELS[kind].label.toLowerCase()})
            </button>
        );
    }

    return (
        <Shell quota={quotaLabel}>
            <fieldset className="mb-3">
                <legend className="sr-only">Explanation style</legend>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-1 p-1 bg-zinc-800/50 rounded-lg border border-zinc-700/30">
                    {kinds.map((k) => {
                        const has = entryOfKind(k).status === 'ready';
                        return (
                            <label key={k} title={KIND_LABELS[k].hint} className="relative">
                                <input
                                    type="radio"
                                    name="ai-coach-kind"
                                    value={k}
                                    checked={k === kind}
                                    onChange={() => onKindChange(k)}
                                    className="peer sr-only"
                                />
                                <span
                                    className={cn(
                                        'flex items-center justify-center gap-1 px-2 py-1 rounded text-xs cursor-pointer transition-all',
                                        'peer-focus-visible:ring-2 peer-focus-visible:ring-violet-500/60',
                                        k === kind ? 'bg-zinc-700 text-white font-medium' : 'text-zinc-400 hover:text-zinc-200',
                                    )}
                                >
                                    {KIND_LABELS[k].label}
                                    {has && (
                                        <>
                                            <span className="h-1.5 w-1.5 rounded-full bg-violet-400" aria-hidden="true" />
                                            <span className="sr-only">(saved)</span>
                                        </>
                                    )}
                                </span>
                            </label>
                        );
                    })}
                </div>
            </fieldset>
            <div aria-live="polite" aria-busy={entry.status === 'loading'}>
                {body}
            </div>
        </Shell>
    );
};

export default AiCoachPanel;
