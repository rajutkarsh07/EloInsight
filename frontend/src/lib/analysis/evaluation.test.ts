import { describe, expect, it } from 'vitest';
import {
    EQUAL_WIN_PROBABILITY,
    STARTING_FEN,
    buildEvalGraphData,
    evalBarPercent,
    fenBeforeMove,
    moveWhiteEval,
    moverOf,
    sideToMove,
    toWhitePerspective,
} from './evaluation';
import { makeMove } from './testMoves';

const AFTER_E4 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
// Fool's mate: white is checkmated, white to move.
const FOOLS_MATE = 'rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3';
// Scholar's mate: black is checkmated, black to move.
const SCHOLARS_MATE = 'r1bqkb1r/pppp1Qpp/2n2n2/4p3/2B1P3/8/PPPP1PPP/RNB1K1NR b KQkq - 0 4';

describe('sideToMove / moverOf', () => {
    it('reads the side to move from the FEN', () => {
        expect(sideToMove(STARTING_FEN)).toBe('white');
        expect(sideToMove(AFTER_E4)).toBe('black');
        expect(sideToMove(undefined)).toBe('white');
    });

    it('the mover is the opponent of the side to move after the move', () => {
        expect(moverOf({ fen: AFTER_E4 })).toBe('white');
        expect(moverOf({ fen: FOOLS_MATE })).toBe('black');
    });
});

describe('toWhitePerspective', () => {
    it('keeps scores when white is to move and flips them when black is', () => {
        expect(toWhitePerspective(STARTING_FEN, 30, null)).toEqual({ evaluation: 30, mateIn: null, matedSide: null });
        expect(toWhitePerspective(AFTER_E4, -30, null)).toEqual({ evaluation: 30, mateIn: null, matedSide: null });
        expect(toWhitePerspective(AFTER_E4, null, 3)).toEqual({ evaluation: null, mateIn: -3, matedSide: null });
    });

    it('mate in 0 records the checkmated side', () => {
        expect(toWhitePerspective(FOOLS_MATE, null, 0)).toEqual({ evaluation: null, mateIn: 0, matedSide: 'white' });
    });
});

describe('moveWhiteEval', () => {
    it('prefers the server white-perspective fields', () => {
        const move = makeMove({ fen: AFTER_E4, evaluation: 999, evaluationWhite: 25, mateInWhite: null });
        expect(moveWhiteEval(move)).toEqual({ evaluation: 25, mateIn: null, matedSide: null });
    });

    it('falls back to the FEN side to move for older responses', () => {
        const move = makeMove({ fen: AFTER_E4, evaluation: -25 });
        expect(moveWhiteEval(move)).toEqual({ evaluation: 25, mateIn: null, matedSide: null });
    });

    it('derives the mated side for a server mate-in-0', () => {
        const move = makeMove({ fen: SCHOLARS_MATE, evaluationWhite: null, mateInWhite: 0 });
        expect(moveWhiteEval(move).matedSide).toBe('black');
    });
});

describe('fenBeforeMove', () => {
    const first = makeMove({ fen: AFTER_E4 });
    const second = makeMove({ fen: 'after-second' });

    it('uses fenBefore when the API sent it', () => {
        expect(fenBeforeMove([makeMove({ fenBefore: 'custom-start' })], 0)).toBe('custom-start');
    });

    it('falls back to the previous move, then the standard start', () => {
        expect(fenBeforeMove([first, second], 1)).toBe(AFTER_E4);
        expect(fenBeforeMove([first], 0)).toBe(STARTING_FEN);
    });
});

describe('evalBarPercent', () => {
    it('scales centipawns between -500 and +500', () => {
        expect(evalBarPercent({ evaluation: 0, mateIn: null, matedSide: null })).toBe(50);
        expect(evalBarPercent({ evaluation: 250, mateIn: null, matedSide: null })).toBe(75);
        expect(evalBarPercent({ evaluation: -2000, mateIn: null, matedSide: null })).toBe(0);
        expect(evalBarPercent({ evaluation: null, mateIn: null, matedSide: null })).toBe(50);
    });

    it('fills the bar for the side that has mate or delivered it', () => {
        expect(evalBarPercent({ evaluation: null, mateIn: 2, matedSide: null })).toBe(100);
        expect(evalBarPercent({ evaluation: null, mateIn: -2, matedSide: null })).toBe(0);
        expect(evalBarPercent({ evaluation: null, mateIn: 0, matedSide: 'black' })).toBe(100);
        expect(evalBarPercent({ evaluation: null, mateIn: 0, matedSide: 'white' })).toBe(0);
    });
});

describe('buildEvalGraphData', () => {
    it('starts with an equal point and plots white-perspective pawns', () => {
        const data = buildEvalGraphData([makeMove({ fen: AFTER_E4, evaluationWhite: 35, mateInWhite: null })]);
        expect(data[0]).toMatchObject({ moveIndex: 0, moveNumber: 'Start', evaluation: 0 });
        expect(data[1]).toMatchObject({ moveIndex: 1, moveNumber: '1.', evaluation: 0.35, displayEval: '+0.3' });
    });

    it('clamps large scores to ±10 pawns', () => {
        const data = buildEvalGraphData([makeMove({ evaluationWhite: -1500, mateInWhite: null })]);
        expect(data[1].evaluation).toBe(-10);
    });

    it('credits a checkmate to the side that delivered it', () => {
        const blackWins = buildEvalGraphData([makeMove({ fen: FOOLS_MATE, evaluationWhite: null, mateInWhite: 0 })]);
        expect(blackWins[1]).toMatchObject({ evaluation: -10, displayEval: '-M0' });

        const whiteWins = buildEvalGraphData([makeMove({ fen: SCHOLARS_MATE, evaluationWhite: null, mateInWhite: 0 })]);
        expect(whiteWins[1]).toMatchObject({ evaluation: 10, displayEval: 'M0' });
    });

    it('labels moves by mover and move number, not array parity', () => {
        // A game from a custom position where black moves first.
        const data = buildEvalGraphData([
            makeMove({ moveNumber: 12, fen: '4k3/8/8/8/8/8/8/4K3 w - - 0 13', classification: 'blunder' }),
        ]);
        expect(data[1]).toMatchObject({ moveNumber: '12...', isNotable: true });
    });
});

describe('EQUAL_WIN_PROBABILITY', () => {
    it('sums to 100', () => {
        const { white, draw, black } = EQUAL_WIN_PROBABILITY;
        expect(white + draw + black).toBe(100);
    });
});
