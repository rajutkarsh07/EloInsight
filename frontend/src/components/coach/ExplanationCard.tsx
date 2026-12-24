import type { ReactNode } from 'react';
import { Cpu, Lightbulb, Search, TrendingUp } from 'lucide-react';
import { cn } from '../../lib/utils';
import { conceptLabel } from '../../lib/coach/coachText';
import type { ExplanationSource } from '../../lib/coach/explanationState';
import type { ExplanationView } from '../../types/coach';

/** Engine facts for the move, taken from the stored Stockfish analysis (never from the model). */
export interface EngineFacts {
    played: string;
    best: string;
    /** Formatted evaluation after the move, e.g. "+1.2" or "M3". */
    evaluation: string;
    centipawnLoss: number | null;
}

interface ExplanationCardProps {
    explanation: ExplanationView;
    source: ExplanationSource;
    facts: EngineFacts | null;
}

const Section = ({ icon, title, text }: { icon: ReactNode; title: string; text: string }) =>
    text.trim() ? (
        <div>
            <h4 className="text-xs text-zinc-500 flex items-center gap-1.5 mb-1">
                {icon}
                {title}
            </h4>
            {/* Model output is rendered as text only. */}
            <p className="text-sm text-zinc-300 leading-relaxed whitespace-pre-line break-words">{text}</p>
        </div>
    ) : null;

/** One AI explanation, anchored to the engine facts it was written from. */
const ExplanationCard = ({ explanation, source, facts }: ExplanationCardProps) => {
    const { content } = explanation;
    return (
        <article className="space-y-3" aria-label="AI explanation">
            {facts && (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs bg-zinc-800/50 rounded-lg px-3 py-2 border border-zinc-700/30">
                    <span className="flex items-center gap-1 text-zinc-500">
                        <Cpu className="h-3 w-3" aria-hidden="true" />
                        Stockfish
                    </span>
                    <dl className="contents">
                    <div className="flex items-center gap-1">
                        <dt className="text-zinc-500">Played</dt>
                        <dd className="font-mono font-semibold text-white">{facts.played}</dd>
                    </div>
                    <div className="flex items-center gap-1">
                        <dt className="text-zinc-500">Best</dt>
                        <dd className="font-mono font-semibold text-emerald-400">{facts.best}</dd>
                    </div>
                    <div className="flex items-center gap-1">
                        <dt className="text-zinc-500">Eval</dt>
                        <dd className="font-mono font-semibold text-zinc-200">{facts.evaluation}</dd>
                    </div>
                    {facts.centipawnLoss !== null && facts.centipawnLoss > 0 && (
                        <div className="flex items-center gap-1">
                            <dt className="text-zinc-500">CP Loss</dt>
                            <dd className="font-mono font-semibold text-orange-400">-{facts.centipawnLoss}</dd>
                        </div>
                    )}
                    </dl>
                </div>
            )}

            <p className="text-sm text-zinc-200 leading-relaxed whitespace-pre-line break-words">{content.summary}</p>

            <Section icon={<Search className="h-3 w-3" aria-hidden="true" />} title="What was missed" text={content.whatWasMissed} />
            <Section icon={<TrendingUp className="h-3 w-3" aria-hidden="true" />} title="Why the best move is better" text={content.whyBestIsBetter} />

            <div className="bg-violet-500/10 rounded-lg p-3 border border-violet-500/20">
                <div className="flex items-center justify-between gap-2 mb-1">
                    <h4 className="text-xs text-violet-300 flex items-center gap-1.5">
                        <Lightbulb className="h-3 w-3" aria-hidden="true" />
                        Lesson
                    </h4>
                    <span className="px-2 py-0.5 rounded-full text-[10px] font-medium bg-violet-500/20 text-violet-300 border border-violet-500/30">
                        {conceptLabel(content.concept)}
                    </span>
                </div>
                <p className="text-sm text-zinc-200 leading-relaxed whitespace-pre-line break-words">{content.lesson}</p>
            </div>

            <p className="flex items-center justify-between gap-2 text-[11px] text-zinc-500 pt-2 border-t border-zinc-700/30">
                <span>AI-generated from the Stockfish analysis. Moves and evaluations come from the engine; the wording may contain mistakes.</span>
                <span
                    className={cn(
                        'flex-shrink-0 px-1.5 py-0.5 rounded border',
                        source === 'generated' ? 'border-violet-500/30 text-violet-300' : 'border-zinc-700/50 text-zinc-400',
                    )}
                >
                    {source === 'generated' ? 'New' : 'Saved'}
                </span>
            </p>
        </article>
    );
};

export default ExplanationCard;
