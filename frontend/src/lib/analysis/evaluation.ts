// Adapters between the API's analysis data and what the viewer displays.
//
// The API is the single source of truth for scores, win probability and
// game insights. Everything here only reads fields the API already sent; the
// one derivation kept on the client is the side to move, which comes from
// the FEN (not from move-index parity, which is wrong for games that start
// from a custom position).

import type { MoveAnalysis, WinProbability } from '../../types/analysis';

export const STARTING_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

/** Win probability of an equal (0.00) position, as the API computes it. */
export const EQUAL_WIN_PROBABILITY: WinProbability = { white: 40, draw: 20, black: 40 };

export type Side = 'white' | 'black';

export interface WhiteEval {
    /** Centipawns from white's perspective (null when the score is a mate). */
    evaluation: number | null;
    /** Mate distance from white's perspective; 0 means `matedSide` is checkmated. */
    mateIn: number | null;
    matedSide: Side | null;
}

export const sideToMove = (fen: string | null | undefined): Side =>
    fen?.trim().split(/\s+/)[1] === 'b' ? 'black' : 'white';

/** The side that played `move` (the opponent of the side to move after it). */
export const moverOf = (move: Pick<MoveAnalysis, 'fen'>): Side =>
    sideToMove(move.fen) === 'white' ? 'black' : 'white';

/**
 * Convert a score relative to the side to move in `fen` into white's
 * perspective. Used only for API responses that predate the
 * `evaluationWhite` / `mateInWhite` fields.
 */
export const toWhitePerspective = (fen: string, evaluation: number | null, mateIn: number | null): WhiteEval => {
    const stm = sideToMove(fen);
    const sign = stm === 'white' ? 1 : -1;
    if (mateIn !== null && mateIn !== undefined) {
        if (mateIn === 0) return { evaluation: null, mateIn: 0, matedSide: stm };
        return { evaluation: null, mateIn: sign * mateIn, matedSide: null };
    }
    return {
        evaluation: evaluation === null || evaluation === undefined ? null : sign * evaluation,
        mateIn: null,
        matedSide: null,
    };
};

/** White-perspective score of the position after `move`. */
export const moveWhiteEval = (move: MoveAnalysis): WhiteEval => {
    if (move.evaluationWhite !== undefined || move.mateInWhite !== undefined) {
        const mateIn = move.mateInWhite ?? null;
        return {
            evaluation: move.evaluationWhite ?? null,
            mateIn,
            matedSide: mateIn === 0 ? sideToMove(move.fen) : null,
        };
    }
    return toWhitePerspective(move.fen, move.evaluation, move.mateIn);
};

/** Position before the move at `index` (0-based), falling back for older analyses. */
export const fenBeforeMove = (moves: MoveAnalysis[], index: number): string =>
    moves[index]?.fenBefore || (index > 0 ? moves[index - 1]?.fen : undefined) || STARTING_FEN;

/** Height (0-100) of white's part of the evaluation bar. */
export const evalBarPercent = (e: WhiteEval): number => {
    if (e.mateIn !== null) {
        if (e.mateIn > 0) return 100;
        if (e.mateIn < 0) return 0;
        if (e.matedSide === 'black') return 100;
        if (e.matedSide === 'white') return 0;
        return 50;
    }
    if (e.evaluation === null) return 50;
    const scaled = Math.max(-500, Math.min(500, e.evaluation));
    return ((scaled + 500) / 1000) * 100;
};

export interface EvalGraphPoint {
    moveIndex: number;
    moveNumber: string;
    evaluation: number;
    displayEval: string;
    playedMove: string;
    classification: string;
    isNotable: boolean;
}

const NOTABLE = ['brilliant', 'great', 'blunder', 'mistake', 'inaccuracy'];

/** Points for the evaluation graph, in pawns from white's perspective, clamped to ±10. */
export const buildEvalGraphData = (moves: MoveAnalysis[]): EvalGraphPoint[] => {
    const data: EvalGraphPoint[] = [{
        moveIndex: 0,
        moveNumber: 'Start',
        evaluation: 0,
        displayEval: '0.0',
        playedMove: '',
        classification: '',
        isNotable: false,
    }];

    moves.forEach((move, index) => {
        const e = moveWhiteEval(move);
        let evalValue = 0;
        let displayEval = '0.0';

        if (e.mateIn !== null) {
            const whiteWins = e.mateIn > 0 || (e.mateIn === 0 && e.matedSide === 'black');
            evalValue = whiteWins ? 10 : -10;
            displayEval = `${whiteWins ? '' : '-'}M${Math.abs(e.mateIn)}`;
        } else if (e.evaluation !== null) {
            evalValue = Math.max(-10, Math.min(10, e.evaluation / 100));
            displayEval = evalValue > 0 ? `+${evalValue.toFixed(1)}` : evalValue.toFixed(1);
        }

        const mover = moverOf(move);
        const fullMove = move.moveNumber || Math.floor(index / 2) + 1;
        data.push({
            moveIndex: index + 1,
            moveNumber: `${fullMove}${mover === 'white' ? '.' : '...'}`,
            evaluation: evalValue,
            displayEval,
            playedMove: move.playedMove,
            classification: move.classification,
            isNotable: NOTABLE.includes(move.classification),
        });
    });

    return data;
};
