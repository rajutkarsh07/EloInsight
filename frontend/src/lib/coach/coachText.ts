import type { CoachApiError } from '../../services/coachService';
import type { ExplanationKind } from '../../types/coach';

export const KIND_LABELS: Record<ExplanationKind, { label: string; hint: string }> = {
    standard: { label: 'Standard', hint: 'A balanced explanation' },
    simpler: { label: 'Simpler', hint: 'Plain words, for newer players' },
    deeper: { label: 'Deeper', hint: 'More detail on the engine line' },
    concept: { label: 'Concept', hint: 'Focus on the idea behind the move' },
};

/** Labels for the backend's CHESS_CONCEPTS; unknown values are humanised. */
const CONCEPT_LABELS: Record<string, string> = {
    hanging_piece: 'Hanging piece',
    fork: 'Fork',
    pin: 'Pin',
    skewer: 'Skewer',
    discovered_attack: 'Discovered attack',
    double_attack: 'Double attack',
    back_rank: 'Back rank',
    mating_attack: 'Mating attack',
    king_safety: 'King safety',
    trapped_piece: 'Trapped piece',
    removing_the_defender: 'Removing the defender',
    deflection: 'Deflection',
    overloaded_piece: 'Overloaded piece',
    zwischenzug: 'Zwischenzug',
    sacrifice: 'Sacrifice',
    promotion: 'Promotion',
    material_trade: 'Material trade',
    piece_activity: 'Piece activity',
    development: 'Development',
    center_control: 'Center control',
    pawn_structure: 'Pawn structure',
    weak_squares: 'Weak squares',
    space_advantage: 'Space advantage',
    initiative: 'Initiative',
    prophylaxis: 'Prophylaxis',
    endgame_technique: 'Endgame technique',
    opening_principles: 'Opening principles',
    missed_win: 'Missed win',
    other: 'General principle',
};

export function conceptLabel(concept: string): string {
    if (CONCEPT_LABELS[concept]) return CONCEPT_LABELS[concept];
    const words = concept.replace(/_/g, ' ').trim();
    return words ? words.charAt(0).toUpperCase() + words.slice(1) : 'General principle';
}

/** "at 00:00 UTC" style reset time in the user's locale. */
export function formatResetTime(iso: string | null | undefined): string | null {
    if (!iso) return null;
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return null;
    return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

export type CoachProblemAction = 'retry' | 'reload' | 'reanalyse' | null;

export interface CoachProblem {
    title: string;
    message: string;
    /** What the user can do about it. */
    action: CoachProblemAction;
    /** Seconds the server asked us to wait before retrying, if any. */
    retryAfterSeconds: number | null;
    /** Warning (user can act, or it resolves soon) vs. a plain notice. */
    tone: 'warning' | 'notice';
}

/** User-facing description of a coach failure. Never shows server or model text. */
export function describeCoachError(error: CoachApiError): CoachProblem {
    const wait = error.retryAfterSeconds;
    const base = { retryAfterSeconds: wait, tone: 'warning' as const };
    switch (error.code) {
        case 'quota_exceeded': {
            const reset = formatResetTime(error.resetsAt);
            return {
                ...base,
                title: 'Daily limit reached',
                message: `You have used all of today's new explanations${reset ? `; more are available from ${reset}` : ''}. Saved explanations are still available.`,
                action: null,
                retryAfterSeconds: null,
            };
        }
        case 'budget_exhausted':
            return { ...base, title: 'AI coach at capacity', message: 'The AI coach has reached its daily capacity. Please try again tomorrow.', action: null, retryAfterSeconds: null };
        case 'provider_busy':
            return { ...base, title: 'AI coach is busy', message: `Too many requests right now. Try again${wait ? ` in about ${wait} s` : ' shortly'}.`, action: 'retry' };
        case 'generation_in_progress':
            return { ...base, title: 'Still generating', message: 'This explanation is still being written. Try again in a few seconds.', action: 'retry' };
        case 'provider_timeout':
            return { ...base, title: 'Took too long', message: 'The AI coach did not respond in time. Your daily limit was not used.', action: 'retry' };
        case 'explanation_failed':
            return { ...base, title: 'No explanation produced', message: 'The AI coach could not produce a reliable explanation for this move. You can try again.', action: 'retry' };
        case 'explanation_refused':
            return { ...base, tone: 'notice', title: 'Explanation not available', message: 'The AI coach declined to explain this move. Try a different explanation style.', action: null };
        case 'analysis_changed':
            return { ...base, title: 'Analysis changed', message: 'This game was re-analysed while the explanation was being written. Reload the page to see the new analysis.', action: 'reload' };
        case 'analysis_unusable':
            return { ...base, tone: 'notice', title: 'Re-analysis needed', message: 'This move was analysed with an older engine format. Re-analyse the game to get AI explanations.', action: 'reanalyse' };
        case 'not_analysed':
            return { ...base, tone: 'notice', title: 'Game not analysed', message: 'Analyse this game to get AI explanations of its key moments.', action: 'reanalyse' };
        case 'move_not_explainable':
            return { ...base, tone: 'notice', title: 'Not a key moment', message: 'AI explanations are available for the key moments of a game.', action: null };
        case 'coach_unavailable':
            return { ...base, tone: 'notice', title: 'AI coach unavailable', message: 'The AI coach is not available right now.', action: null };
        case 'network':
            return { ...base, title: 'Connection problem', message: 'Could not reach the server. Check your connection and try again.', action: 'retry' };
        case 'game_not_found':
            return { ...base, tone: 'notice', title: 'Game not found', message: 'This game could not be found.', action: null };
        case 'cancelled':
            return { ...base, tone: 'notice', title: 'Cancelled', message: 'The request was cancelled.', action: 'retry' };
        default:
            return { ...base, title: 'Something went wrong', message: 'The explanation could not be loaded. Please try again.', action: 'retry' };
    }
}
