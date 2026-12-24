/**
 * Integration point for future AI coaching. Nothing here calls a language model.
 *
 * `buildCoachingContext` turns a stored, Stockfish-backed analysis into a small,
 * typed, size-bounded document that a coaching provider can explain. The engine
 * stays authoritative: every number and move in the context comes from stored
 * analysis rows, and a provider is expected to explain them, not re-evaluate
 * the position.
 *
 * The function is pure, so it can be tested and used anywhere (HTTP endpoint,
 * queue worker, batch job) without Nest or Prisma.
 */

import {
    FocusArea,
    GameInsights,
    PhaseStats,
    Side,
    WinProbability,
    toWhitePerspective,
    winProbability,
} from '../insights/game-insights';

export const COACHING_CONTEXT_VERSION = 1;
/** Upper bound on moments, so the context has a predictable size. */
export const MAX_COACHING_MOMENTS = 12;
/** Plies of each principal variation / candidate line kept. */
export const MAX_LINE_PLIES = 6;
/** Candidate lines kept per moment. */
export const MAX_CANDIDATE_LINES = 3;

/** Score from white's perspective. Exactly one of the fields is non-null, or both are null when unknown. */
export interface WhiteScore {
    centipawns: number | null;
    /** + white mates, - black mates, 0 = the side to move is checkmated. */
    mateIn: number | null;
}

export interface CoachingCandidateLine {
    rank: number;
    moveSan: string | null;
    moveUci: string;
    score: WhiteScore;
    line: string[];
}

export type CoachingMomentReason = 'key_moment' | 'blunder' | 'mistake' | 'missed_win' | 'brilliant' | 'great';

export interface CoachingMoment {
    /** 1-based index into the move list (same as KeyMoment.moveIndex). */
    moveIndex: number;
    halfMove: number;
    moveNumber: number;
    side: Side;
    reasons: CoachingMomentReason[];
    classification: string;
    centipawnLoss: number | null;
    played: { san: string; uci: string | null };
    engineBest: { san: string | null; uci: string | null };
    /** Null for analyses stored before fen_before existed. */
    fenBefore: string | null;
    fenAfter: string;
    scoreBefore: WhiteScore | null;
    scoreAfter: WhiteScore;
    winProbabilityAfter: WinProbability;
    /** Engine's continuation after the played move, in UCI. */
    principalVariation: string[];
    /** Engine's alternatives in fenBefore, best first. */
    candidateLines: CoachingCandidateLine[];
}

export interface CoachingPlayerSummary {
    name: string;
    accuracy: number;
    acpl: number;
    blunders: number;
    mistakes: number;
    inaccuracies: number;
    missedWins: number;
    brilliantMoves: number;
    greatMoves: number;
    gameRating: number;
    ratingDescription: string;
    focusAreas: FocusArea[];
    phases: Record<'opening' | 'middlegame' | 'endgame', PhaseStats> | null;
}

export interface CoachingContext {
    version: typeof COACHING_CONTEXT_VERSION;
    /** Where the facts come from; a provider must not contradict them. */
    source: { engine: string; depth: number; analyzedAt: string };
    game: {
        id: string;
        white: string;
        black: string;
        result: string;
        timeControl: string;
        openingName: string | null;
        playedAt: string;
        totalPlies: number;
    };
    /** The side being coached, or null to cover both players. */
    perspective: Side | null;
    players: Record<Side, CoachingPlayerSummary>;
    moments: CoachingMoment[];
}

/** What a future provider would return. Not produced anywhere in this phase. */
export interface CoachingNarrative {
    contextVersion: number;
    provider: string;
    summary: string;
    moments: Array<{ moveIndex: number; explanation: string }>;
    focusAreas: Array<{ area: string; advice: string }>;
}

/** Contract for a future coaching provider (LLM or rule-based). No implementation yet. */
export interface CoachingProvider {
    readonly name: string;
    explain(context: CoachingContext): Promise<CoachingNarrative>;
}

// ---------------------------------------------------------------------------
// Input: the stored analysis as GET /analysis/game/:gameId returns it.

interface SourceMetrics {
    accuracy: number;
    acpl: number;
    blunders: number;
    mistakes: number;
    inaccuracies: number;
    brilliantMoves: number;
    greatMoves?: number;
    missedWins?: number;
}

interface SourceCandidateLine {
    rank?: number;
    moveUci?: string;
    moveSan?: string;
    evaluation?: { centipawns?: number | null; mateIn?: number | null; isMate?: boolean } | null;
    pv?: string[];
}

export interface CoachingSourceMove {
    moveNumber: number;
    halfMove: number;
    fen: string;
    evaluation: number | null;
    mateIn: number | null;
    fenBefore?: string | null;
    evaluationBefore?: number | null;
    mateInBefore?: number | null;
    candidateLines?: unknown;
    bestMove: string | null;
    bestMoveUci?: string | null;
    playedMove: string;
    playedMoveUci?: string | null;
    classification: string;
    centipawnLoss: number | null;
    /** Stored as JSON; expected to be an array of UCI moves. */
    pv: unknown;
}

export interface CoachingSource {
    game: {
        id: string;
        whitePlayer: string;
        blackPlayer: string;
        result: string;
        timeControl: string;
        playedAt: string;
        openingName?: string | null;
    };
    whiteMetrics: SourceMetrics;
    blackMetrics: SourceMetrics;
    moves: CoachingSourceMove[];
    insights: GameInsights;
    analysisDepth: number;
    engineVersion: string;
    analyzedAt: string;
}

const REASON_BY_CLASSIFICATION: Record<string, CoachingMomentReason> = {
    blunder: 'blunder',
    mistake: 'mistake',
    missed_win: 'missed_win',
    brilliant: 'brilliant',
    great: 'great',
};

/** Lower ranks are kept first when there are too many moments. */
const REASON_RANK: Record<CoachingMomentReason, number> = {
    blunder: 0,
    missed_win: 1,
    key_moment: 2,
    mistake: 3,
    brilliant: 4,
    great: 5,
};

const uciList = (raw: unknown): string[] =>
    Array.isArray(raw) ? raw.filter((m): m is string => typeof m === 'string').slice(0, MAX_LINE_PLIES) : [];

const moverOf = (fenAfter: string): Side => (fenAfter.split(' ')[1] === 'b' ? 'white' : 'black');

function whiteScore(fen: string, evaluation: number | null | undefined, mateIn: number | null | undefined): WhiteScore {
    const e = toWhitePerspective(fen, evaluation ?? null, mateIn ?? null);
    return { centipawns: e.evaluationWhite, mateIn: e.mateInWhite };
}

function candidateLines(raw: unknown, fenBefore: string | null): CoachingCandidateLine[] {
    if (!Array.isArray(raw) || !fenBefore) return [];
    return (raw as SourceCandidateLine[])
        .filter((l) => l && typeof l.moveUci === 'string' && l.moveUci.length > 0)
        .slice(0, MAX_CANDIDATE_LINES)
        .map((l, i) => {
            const ev = l.evaluation ?? {};
            const isMate = ev.isMate ?? (ev.mateIn !== null && ev.mateIn !== undefined);
            return {
                rank: l.rank ?? i + 1,
                moveSan: l.moveSan || null,
                moveUci: l.moveUci as string,
                score: whiteScore(fenBefore, isMate ? null : ev.centipawns, isMate ? ev.mateIn : null),
                line: uciList(l.pv),
            };
        });
}

function playerSummary(side: Side, name: string, m: SourceMetrics, insights: GameInsights): CoachingPlayerSummary {
    const phases = insights.phaseBreakdown;
    return {
        name,
        accuracy: m.accuracy,
        acpl: m.acpl,
        blunders: m.blunders,
        mistakes: m.mistakes,
        inaccuracies: m.inaccuracies,
        missedWins: m.missedWins ?? 0,
        brilliantMoves: m.brilliantMoves,
        greatMoves: m.greatMoves ?? 0,
        gameRating: insights.gameRating[side],
        ratingDescription: insights.ratingDescription[side],
        focusAreas: insights.focusAreas[side],
        phases: phases
            ? { opening: phases.opening[side], middlegame: phases.middlegame[side], endgame: phases.endgame[side] }
            : null,
    };
}

/**
 * Build the coaching context for a stored analysis.
 *
 * Moments are the server's key moments plus every blunder, missed win,
 * mistake, brilliant and great move (for `perspective` only, when given),
 * ranked by severity, capped at MAX_COACHING_MOMENTS and returned in game
 * order.
 */
export function buildCoachingContext(source: CoachingSource, perspective: Side | null = null): CoachingContext {
    const reasons = new Map<number, Set<CoachingMomentReason>>();
    const add = (moveIndex: number, reason: CoachingMomentReason) => {
        if (!reasons.has(moveIndex)) reasons.set(moveIndex, new Set());
        reasons.get(moveIndex)!.add(reason);
    };

    for (const km of source.insights.keyMoments) add(km.moveIndex, 'key_moment');
    source.moves.forEach((move, i) => {
        const reason = REASON_BY_CLASSIFICATION[move.classification];
        if (reason) add(i + 1, reason);
    });

    const moments: CoachingMoment[] = [];
    for (const [moveIndex, set] of reasons) {
        const move = source.moves[moveIndex - 1];
        if (!move) continue;
        const side = moverOf(move.fen);
        if (perspective && side !== perspective) continue;

        const fenBefore = move.fenBefore || null;
        const after = toWhitePerspective(move.fen, move.evaluation, move.mateIn);
        moments.push({
            moveIndex,
            halfMove: move.halfMove,
            moveNumber: move.moveNumber,
            side,
            reasons: [...set].sort((a, b) => REASON_RANK[a] - REASON_RANK[b]),
            classification: move.classification,
            centipawnLoss: move.centipawnLoss,
            played: { san: move.playedMove, uci: move.playedMoveUci ?? null },
            engineBest: { san: move.bestMove || null, uci: move.bestMoveUci ?? null },
            fenBefore,
            fenAfter: move.fen,
            scoreBefore: fenBefore ? whiteScore(fenBefore, move.evaluationBefore, move.mateInBefore) : null,
            scoreAfter: { centipawns: after.evaluationWhite, mateIn: after.mateInWhite },
            winProbabilityAfter: winProbability(after),
            principalVariation: uciList(move.pv),
            candidateLines: candidateLines(move.candidateLines, fenBefore),
        });
    }

    const kept = moments
        .sort((a, b) =>
            REASON_RANK[a.reasons[0]] - REASON_RANK[b.reasons[0]]
            || (b.centipawnLoss ?? 0) - (a.centipawnLoss ?? 0)
            || a.moveIndex - b.moveIndex)
        .slice(0, MAX_COACHING_MOMENTS)
        .sort((a, b) => a.moveIndex - b.moveIndex);

    return {
        version: COACHING_CONTEXT_VERSION,
        source: { engine: source.engineVersion, depth: source.analysisDepth, analyzedAt: source.analyzedAt },
        game: {
            id: source.game.id,
            white: source.game.whitePlayer,
            black: source.game.blackPlayer,
            result: source.game.result,
            timeControl: source.game.timeControl,
            openingName: source.game.openingName ?? null,
            playedAt: source.game.playedAt,
            totalPlies: source.moves.length,
        },
        perspective,
        players: {
            white: playerSummary('white', source.game.whitePlayer, source.whiteMetrics, source.insights),
            black: playerSummary('black', source.game.blackPlayer, source.blackMetrics, source.insights),
        },
        moments: kept,
    };
}
