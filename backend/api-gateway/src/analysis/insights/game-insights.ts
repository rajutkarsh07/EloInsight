/**
 * Server-side game insights derived from stored Stockfish analysis.
 *
 * These were previously computed in the browser (AnalysisViewer.tsx). They
 * live here so every client (web, admin, future AI coaching) gets identical
 * numbers from one implementation. Formulas are kept identical to the former
 * frontend versions so the UI does not change, except where the frontend
 * version was wrong (noted inline).
 *
 * All functions are pure: they take stored move rows and return plain data.
 */

export type Side = 'white' | 'black';

/** Minimal per-move input (a PositionAnalysis row). */
export interface InsightMove {
    halfMove: number;
    /** FEN after the move; side to move = opponent of the mover. */
    fen: string;
    /** Evaluation of `fen`, relative to the side to move in `fen`. */
    evaluation: number | null;
    mateIn: number | null;
    classification: string; // lower-case, e.g. 'blunder'
    centipawnLoss: number | null;
    playedMove: string;
}

export interface WinProbability {
    white: number;
    draw: number;
    black: number;
}

export interface WhitePerspectiveEval {
    /** Centipawns from white's perspective (null for mate scores). */
    evaluationWhite: number | null;
    /** Mate distance from white's perspective (+ white mates, - black mates, 0 = game over by mate). */
    mateInWhite: number | null;
    /** Side that has been checkmated in this position, if any. */
    matedSide: Side | null;
}

export interface PlayerMetricsInput {
    accuracy: number;
    brilliantMoves: number;
    goodMoves: number;
    inaccuracies: number;
    mistakes: number;
    blunders: number;
}

export interface PhaseStats {
    acpl: number;
    moves: number;
    brilliant: number;
    best: number;
    good: number;
    book: number;
    inaccuracies: number;
    mistakes: number;
    blunders: number;
}

export type PhaseBreakdown = Record<'opening' | 'middlegame' | 'endgame', Record<Side, PhaseStats>>;

export interface KeyMoment {
    /** 1-based index into the move list (same convention as the viewer's currentMoveIndex). */
    moveIndex: number;
    halfMove: number;
    evalSwing: number;
    type: 'blunder' | 'mistake' | 'brilliant' | 'turning_point';
    description: string;
}

export interface FocusArea {
    area: string;
    reason: string;
    priority: 'high' | 'medium' | 'low';
}

/** Half-move boundaries used for phases (unchanged from the viewer). */
export const OPENING_END_PLY = 20;
export const MIDDLEGAME_END_PLY = 40;
/** Mate scores are treated as this many centipawns when measuring swings. */
export const MATE_SWING_CP = 1000;

function sideToMove(fen: string): Side {
    return fen.split(' ')[1] === 'b' ? 'black' : 'white';
}

const otherSide = (s: Side): Side => (s === 'white' ? 'black' : 'white');

/**
 * Convert a stored evaluation (side-to-move relative) to white's perspective.
 * Uses the FEN's side to move instead of half-move parity, so games that start
 * from a custom position (black to move first) are handled correctly.
 */
export function toWhitePerspective(fen: string, evaluation: number | null, mateIn: number | null): WhitePerspectiveEval {
    const stm = sideToMove(fen);
    const sign = stm === 'white' ? 1 : -1;
    if (mateIn !== null && mateIn !== undefined) {
        if (mateIn === 0) {
            return { evaluationWhite: null, mateInWhite: 0, matedSide: stm };
        }
        return { evaluationWhite: null, mateInWhite: sign * mateIn, matedSide: null };
    }
    return {
        evaluationWhite: evaluation === null || evaluation === undefined ? null : sign * evaluation,
        mateInWhite: null,
        matedSide: null,
    };
}

/**
 * Win/draw/loss estimate from white's perspective (same sigmoid and draw
 * heuristic the viewer used). Checkmate positions use the mated side instead
 * of the game result / move parity fallback the viewer needed.
 */
export function winProbability(e: WhitePerspectiveEval): WinProbability {
    if (e.mateInWhite !== null) {
        if (e.mateInWhite === 0) {
            if (e.matedSide === 'black') return { white: 100, draw: 0, black: 0 };
            if (e.matedSide === 'white') return { white: 0, draw: 0, black: 100 };
            return { white: 50, draw: 0, black: 50 };
        }
        return e.mateInWhite > 0 ? { white: 100, draw: 0, black: 0 } : { white: 0, draw: 0, black: 100 };
    }
    const cp = e.evaluationWhite;
    if (cp === null) return { white: 50, draw: 0, black: 50 };

    const winProb = 50 + 50 * (2 / (1 + Math.exp(-0.004 * cp)) - 1);
    const drawProb = Math.max(0, 20 - Math.abs(cp) / 25);
    const adjustedWhite = Math.max(0, Math.min(100, winProb - drawProb / 2));
    const adjustedBlack = Math.max(0, Math.min(100, 100 - winProb - drawProb / 2));
    return {
        white: Math.round(adjustedWhite),
        draw: Math.round(drawProb),
        black: Math.round(adjustedBlack),
    };
}

/** White-perspective score in centipawns with mates mapped to ±MATE_SWING_CP. */
export function whiteScoreCp(e: WhitePerspectiveEval): number {
    if (e.mateInWhite !== null) {
        if (e.mateInWhite === 0) return e.matedSide === 'white' ? -MATE_SWING_CP : e.matedSide === 'black' ? MATE_SWING_CP : 0;
        return e.mateInWhite > 0 ? MATE_SWING_CP : -MATE_SWING_CP;
    }
    return e.evaluationWhite ?? 0;
}

function moverOf(move: InsightMove): Side {
    return otherSide(sideToMove(move.fen));
}

const capitalize = (s: Side) => (s === 'white' ? 'White' : 'Black');

/**
 * Biggest evaluation swings (top 5).
 *
 * Fixes the former frontend version, which flipped BOTH the previous and the
 * current evaluation on even indices (and neither on odd ones), so the swing
 * was measured between values from different perspectives.
 */
export function keyMoments(moves: InsightMove[]): KeyMoment[] {
    if (moves.length < 2) return [];
    const scores = moves.map((m) => whiteScoreCp(toWhitePerspective(m.fen, m.evaluation, m.mateIn)));
    const moments: KeyMoment[] = [];

    for (let i = 1; i < moves.length; i++) {
        const move = moves[i];
        const evalSwing = Math.abs(scores[i] - scores[i - 1]);
        const who = capitalize(moverOf(move));
        const c = move.classification;
        const base = { moveIndex: i + 1, halfMove: move.halfMove, evalSwing };

        if (c === 'blunder' || evalSwing > 200) {
            moments.push({
                ...base,
                type: c === 'blunder' ? 'blunder' : c === 'brilliant' ? 'brilliant' : 'turning_point',
                description:
                    c === 'blunder'
                        ? `${who} blunders with ${move.playedMove}`
                        : c === 'brilliant'
                            ? `Brilliant ${move.playedMove}!`
                            : `Game-changing ${move.playedMove}`,
            });
        } else if (c === 'brilliant') {
            moments.push({ ...base, type: 'brilliant', description: `Brilliant ${move.playedMove}!` });
        } else if (c === 'mistake' && evalSwing > 100) {
            moments.push({ ...base, type: 'mistake', description: `${who} mistakes with ${move.playedMove}` });
        }
    }

    return moments.sort((a, b) => b.evalSwing - a.evalSwing).slice(0, 5);
}

function emptyPhase(): PhaseStats {
    return { acpl: 0, moves: 0, brilliant: 0, best: 0, good: 0, book: 0, inaccuracies: 0, mistakes: 0, blunders: 0 };
}

/** Per-phase statistics (opening < 20 plies, middlegame < 40, endgame rest). */
export function phaseBreakdown(moves: InsightMove[]): PhaseBreakdown | null {
    if (moves.length === 0) return null;
    const totals: Record<string, Record<Side, { cpl: number; stats: PhaseStats }>> = {};
    for (const phase of ['opening', 'middlegame', 'endgame']) {
        totals[phase] = { white: { cpl: 0, stats: emptyPhase() }, black: { cpl: 0, stats: emptyPhase() } };
    }

    moves.forEach((move, i) => {
        const phase = i < OPENING_END_PLY ? 'opening' : i < MIDDLEGAME_END_PLY ? 'middlegame' : 'endgame';
        const bucket = totals[phase][moverOf(move)];
        bucket.cpl += move.centipawnLoss || 0;
        bucket.stats.moves++;
        switch (move.classification) {
            case 'brilliant': bucket.stats.brilliant++; break;
            case 'best': bucket.stats.best++; break;
            case 'good': case 'excellent': case 'great': bucket.stats.good++; break;
            case 'book': bucket.stats.book++; break;
            case 'inaccuracy': bucket.stats.inaccuracies++; break;
            case 'mistake': bucket.stats.mistakes++; break;
            case 'blunder': bucket.stats.blunders++; break;
        }
    });

    const finish = (b: { cpl: number; stats: PhaseStats }): PhaseStats => ({
        ...b.stats,
        acpl: b.stats.moves > 0 ? b.cpl / b.stats.moves : 0,
    });
    return {
        opening: { white: finish(totals.opening.white), black: finish(totals.opening.black) },
        middlegame: { white: finish(totals.middlegame.white), black: finish(totals.middlegame.black) },
        endgame: { white: finish(totals.endgame.white), black: finish(totals.endgame.black) },
    };
}

const RATING_BRACKETS: Array<[number, number]> = [
    [98, 2800], [95, 2500], [92, 2300], [90, 2100], [87, 1900], [84, 1750], [80, 1600],
    [75, 1450], [70, 1300], [65, 1150], [60, 1000], [55, 900], [50, 800], [40, 650],
];
const RATING_INTERPOLATION = [
    { min: 95, max: 98, low: 2500, high: 2800 },
    { min: 92, max: 95, low: 2300, high: 2500 },
    { min: 90, max: 92, low: 2100, high: 2300 },
    { min: 87, max: 90, low: 1900, high: 2100 },
    { min: 84, max: 87, low: 1750, high: 1900 },
    { min: 80, max: 84, low: 1600, high: 1750 },
    { min: 75, max: 80, low: 1450, high: 1600 },
    { min: 70, max: 75, low: 1300, high: 1450 },
    { min: 65, max: 70, low: 1150, high: 1300 },
    { min: 60, max: 65, low: 1000, high: 1150 },
];

/** "Played like" game rating from accuracy and move quality (viewer formula). */
export function gameRating(m: PlayerMetricsInput): number {
    const accuracy = m.accuracy;
    let base = 500;
    for (const [min, rating] of RATING_BRACKETS) {
        if (accuracy >= min) {
            base = rating;
            break;
        }
    }
    for (const b of RATING_INTERPOLATION) {
        if (accuracy >= b.min && accuracy < b.max) {
            base = b.low + ((accuracy - b.min) / (b.max - b.min)) * (b.high - b.low);
            break;
        }
    }
    const rating =
        base +
        m.brilliantMoves * 75 +
        m.goodMoves * 5 -
        m.inaccuracies * 15 -
        m.mistakes * 40 -
        m.blunders * 100;
    return Math.round(Math.max(100, Math.min(3500, rating)));
}

export function ratingDescription(rating: number): string {
    if (rating >= 2700) return 'Super GM';
    if (rating >= 2500) return 'Grandmaster';
    if (rating >= 2300) return 'Master';
    if (rating >= 2100) return 'Expert';
    if (rating >= 1900) return 'Class A';
    if (rating >= 1700) return 'Class B';
    if (rating >= 1500) return 'Class C';
    if (rating >= 1300) return 'Class D';
    if (rating >= 1100) return 'Class E';
    if (rating >= 900) return 'Beginner';
    return 'Novice';
}

/** Rule-based training suggestions for one side (top 3, viewer rules). */
export function focusAreas(phases: PhaseBreakdown | null, side: Side, metrics: { blunders: number; inaccuracies: number }): FocusArea[] {
    if (!phases) return [];
    const out: FocusArea[] = [];
    const opening = phases.opening[side];
    const middlegame = phases.middlegame[side];
    const endgame = phases.endgame[side];

    if (opening.acpl > 30 || opening.mistakes + opening.blunders > 1) {
        out.push({
            area: 'Opening Preparation',
            reason: `High ACPL (${opening.acpl.toFixed(0)}) in the opening phase`,
            priority: opening.blunders > 0 ? 'high' : 'medium',
        });
    }
    if (middlegame.blunders > 0) {
        out.push({ area: 'Tactical Awareness', reason: `${middlegame.blunders} blunder(s) in the middlegame`, priority: 'high' });
    }
    if (middlegame.mistakes > 1) {
        out.push({
            area: 'Calculation & Visualization',
            reason: `${middlegame.mistakes} mistakes in middlegame complications`,
            priority: 'medium',
        });
    }
    if (endgame.moves > 5 && (endgame.acpl > 40 || endgame.mistakes + endgame.blunders > 0)) {
        out.push({
            area: 'Endgame Technique',
            reason: `Errors in the endgame phase (ACPL: ${endgame.acpl.toFixed(0)})`,
            priority: endgame.blunders > 0 ? 'high' : 'medium',
        });
    }
    if (metrics.blunders >= 2) {
        out.push({
            area: 'Blunder Prevention',
            reason: `${metrics.blunders} total blunders - practice "checks, captures, threats"`,
            priority: 'high',
        });
    }
    if (metrics.inaccuracies > 5) {
        out.push({
            area: 'Positional Understanding',
            reason: `${metrics.inaccuracies} inaccuracies suggest positional gaps`,
            priority: 'low',
        });
    }
    return out.slice(0, 3);
}

export interface GameInsights {
    keyMoments: KeyMoment[];
    phaseBreakdown: PhaseBreakdown | null;
    gameRating: Record<Side, number>;
    ratingDescription: Record<Side, string>;
    focusAreas: Record<Side, FocusArea[]>;
}

export function computeGameInsights(
    moves: InsightMove[],
    metrics: Record<Side, PlayerMetricsInput>,
): GameInsights {
    const phases = phaseBreakdown(moves);
    const rating = { white: gameRating(metrics.white), black: gameRating(metrics.black) };
    return {
        keyMoments: keyMoments(moves),
        phaseBreakdown: phases,
        gameRating: rating,
        ratingDescription: { white: ratingDescription(rating.white), black: ratingDescription(rating.black) },
        focusAreas: {
            white: focusAreas(phases, 'white', metrics.white),
            black: focusAreas(phases, 'black', metrics.black),
        },
    };
}
