import { AlertTriangle, Info, RefreshCw, RotateCw } from 'lucide-react';
import { cn } from '../../lib/utils';
import type { CoachProblem, CoachProblemAction } from '../../lib/coach/coachText';

const ACTION_LABELS: Record<Exclude<CoachProblemAction, null>, string> = {
    retry: 'Try again',
    reload: 'Reload page',
    reanalyse: 'Go to games',
};

interface CoachUnavailableProps {
    problem: CoachProblem;
    /** Called with the problem's action; the button is hidden when this is missing. */
    onAction?: (action: Exclude<CoachProblemAction, null>) => void;
    className?: string;
}

/** Why the coach cannot show an explanation right now, and what the user can do about it. */
const CoachUnavailable = ({ problem, onAction, className }: CoachUnavailableProps) => {
    const warning = problem.tone === 'warning';
    const Icon = warning ? AlertTriangle : Info;
    const action = problem.action;
    return (
        <div
            role={warning ? 'alert' : 'status'}
            className={cn(
                'rounded-lg p-3 border flex gap-3',
                warning ? 'bg-amber-500/10 border-amber-500/20' : 'bg-zinc-800/50 border-zinc-700/30',
                className,
            )}
        >
            <Icon className={cn('h-4 w-4 flex-shrink-0 mt-0.5', warning ? 'text-amber-400' : 'text-zinc-400')} aria-hidden="true" />
            <div className="flex-1 min-w-0">
                <p className={cn('text-sm font-medium', warning ? 'text-amber-200' : 'text-zinc-300')}>{problem.title}</p>
                <p className="text-xs text-zinc-400 mt-0.5">{problem.message}</p>
                {action && onAction && (
                    <button
                        type="button"
                        onClick={() => onAction(action)}
                        className="mt-2 inline-flex items-center gap-1.5 px-2.5 py-1 rounded text-xs font-medium
                                   bg-zinc-700/60 text-zinc-200 hover:bg-zinc-700 border border-zinc-600/50 transition-all
                                   focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-500/60"
                    >
                        {action === 'reload' ? <RefreshCw className="h-3 w-3" aria-hidden="true" /> : <RotateCw className="h-3 w-3" aria-hidden="true" />}
                        {ACTION_LABELS[action]}
                    </button>
                )}
            </div>
        </div>
    );
};

export default CoachUnavailable;
