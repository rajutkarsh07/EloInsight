import {
    computeGameInsights,
    focusAreas,
    gameRating,
    InsightMove,
    keyMoments,
    phaseBreakdown,
    ratingDescription,
    toWhitePerspective,
    winProbability,
} from './game-insights';

// FENs only need a correct side-to-move field for these functions.
const AFTER_WHITE = '8/8/8/8/8/8/8/8 b - - 0 1'; // black to move
const AFTER_BLACK = '8/8/8/8/8/8/8/8 w - - 0 2'; // white to move

const move = (i: number, evaluation: number | null, extra: Partial<InsightMove> = {}): InsightMove => ({
    halfMove: i,
    fen: i % 2 === 0 ? AFTER_WHITE : AFTER_BLACK,
    evaluation,
    mateIn: null,
    classification: 'best',
    centipawnLoss: 0,
    playedMove: `m${i}`,
    ...extra,
});

describe('toWhitePerspective', () => {
    it('flips scores when black is to move', () => {
        expect(toWhitePerspective(AFTER_WHITE, 50, null)).toEqual({ evaluationWhite: -50, mateInWhite: null, matedSide: null });
        expect(toWhitePerspective(AFTER_BLACK, 50, null)).toEqual({ evaluationWhite: 50, mateInWhite: null, matedSide: null });
    });

    it('flips mate distances and recognises checkmate', () => {
        expect(toWhitePerspective(AFTER_WHITE, null, 3).mateInWhite).toBe(-3); // black mates in 3
        expect(toWhitePerspective(AFTER_WHITE, null, 0)).toEqual({ evaluationWhite: null, mateInWhite: 0, matedSide: 'black' });
    });

    it('uses the FEN side to move, not half-move parity (custom start positions)', () => {
        // A game starting with black to move: half-move 0 is a BLACK move, after which white is to move.
        expect(toWhitePerspective(AFTER_BLACK, 120, null).evaluationWhite).toBe(120);
    });
});

describe('winProbability', () => {
    it('matches the former frontend formula', () => {
        expect(winProbability({ evaluationWhite: 0, mateInWhite: null, matedSide: null })).toEqual({ white: 40, draw: 20, black: 40 });
        expect(winProbability({ evaluationWhite: 200, mateInWhite: null, matedSide: null })).toEqual({ white: 63, draw: 12, black: 25 });
        expect(winProbability({ evaluationWhite: null, mateInWhite: null, matedSide: null })).toEqual({ white: 50, draw: 0, black: 50 });
    });

    it('handles mates and checkmate without needing the game result', () => {
        expect(winProbability({ evaluationWhite: null, mateInWhite: 2, matedSide: null }).white).toBe(100);
        expect(winProbability({ evaluationWhite: null, mateInWhite: -2, matedSide: null }).black).toBe(100);
        expect(winProbability({ evaluationWhite: null, mateInWhite: 0, matedSide: 'white' }).black).toBe(100);
        expect(winProbability({ evaluationWhite: null, mateInWhite: 0, matedSide: 'black' }).white).toBe(100);
    });
});

describe('keyMoments', () => {
    it('measures swings in a single (white) perspective', () => {
        // White-perspective evals: +30, +40 (stable), then black blunders to +450.
        const moves = [
            move(0, -30),            // after white: black to move, -30 → white +30
            move(1, 40),             // after black: white to move, +40
            move(2, -45),            // white +45
            move(3, 450, { classification: 'blunder', playedMove: 'Qxh2??' }), // white +450
        ];
        const moments = keyMoments(moves);
        expect(moments).toHaveLength(1);
        expect(moments[0]).toMatchObject({ moveIndex: 4, halfMove: 3, type: 'blunder', description: 'Black blunders with Qxh2??' });
        expect(moments[0].evalSwing).toBe(405);
        // The old frontend version flipped both values on even indices and
        // reported a 10cp/85cp swing for the quiet moves 1-2; none are reported now.
    });

    it('keeps the top 5 by swing and labels brilliant and mistake moves', () => {
        const moves: InsightMove[] = [move(0, 0)];
        for (let i = 1; i < 10; i++) {
            const white = i % 2 === 0 ? -(i * 300) : i * 300; // alternating huge swings
            moves.push(move(i, white));
        }
        moves.push(move(10, -0, { classification: 'brilliant' }));
        expect(keyMoments(moves)).toHaveLength(5);

        const small = [move(0, -20), move(1, 150, { classification: 'mistake' }), move(2, -10, { classification: 'brilliant' })];
        const types = keyMoments(small).map((m) => m.type).sort();
        expect(types).toEqual(['brilliant', 'mistake']);
    });

    it('treats mate scores as large swings', () => {
        const moves = [move(0, -20), move(1, null, { mateIn: 3, classification: 'blunder' })];
        expect(keyMoments(moves)[0].evalSwing).toBe(980);
    });
});

describe('phaseBreakdown', () => {
    it('splits at 20 and 40 half-moves and attributes moves by mover', () => {
        const moves = Array.from({ length: 46 }, (_, i) =>
            move(i, 0, { centipawnLoss: i === 25 ? 120 : 10, classification: i === 25 ? 'mistake' : i === 44 ? 'blunder' : 'good' }),
        );
        const p = phaseBreakdown(moves)!;
        expect(p.opening.white.moves).toBe(10);
        expect(p.opening.black.moves).toBe(10);
        expect(p.middlegame.black.mistakes).toBe(1); // half-move 25 is black's
        expect(p.middlegame.black.acpl).toBe((9 * 10 + 120) / 10);
        expect(p.endgame.white.blunders).toBe(1); // half-move 44 is white's
        expect(p.endgame.white.moves).toBe(3);
        expect(p.opening.white.good).toBe(10);
    });

    it('returns null for an empty game', () => {
        expect(phaseBreakdown([])).toBeNull();
    });
});

describe('gameRating', () => {
    const m = (accuracy: number, extra = {}) => ({ accuracy, brilliantMoves: 0, goodMoves: 0, inaccuracies: 0, mistakes: 0, blunders: 0, ...extra });

    it('matches the former frontend formula', () => {
        expect(gameRating(m(99))).toBe(2800);
        expect(gameRating(m(93.5))).toBe(2400); // interpolated 2300..2500
        expect(gameRating(m(45))).toBe(650);
        expect(gameRating(m(80, { brilliantMoves: 1, goodMoves: 4, inaccuracies: 2, mistakes: 1, blunders: 1 }))).toBe(1600 + 75 + 20 - 30 - 40 - 100);
        expect(gameRating(m(0, { blunders: 10 }))).toBe(100);
    });

    it('describes ratings', () => {
        expect(ratingDescription(2750)).toBe('Super GM');
        expect(ratingDescription(1950)).toBe('Class A');
        expect(ratingDescription(500)).toBe('Novice');
    });
});

describe('focusAreas / computeGameInsights', () => {
    it('produces rule-based suggestions for each side', () => {
        const moves = Array.from({ length: 30 }, (_, i) =>
            move(i, 0, { classification: i === 21 || i === 23 ? 'blunder' : 'good', centipawnLoss: i === 21 || i === 23 ? 400 : 5 }),
        );
        const metrics = {
            white: { accuracy: 80, brilliantMoves: 0, goodMoves: 10, inaccuracies: 0, mistakes: 0, blunders: 0 },
            black: { accuracy: 60, brilliantMoves: 0, goodMoves: 5, inaccuracies: 6, mistakes: 0, blunders: 2 },
        };
        const insights = computeGameInsights(moves, metrics);
        expect(insights.focusAreas.white).toEqual([]);
        expect(insights.focusAreas.black.map((f) => f.area)).toEqual(['Tactical Awareness', 'Blunder Prevention', 'Positional Understanding']);
        expect(insights.gameRating.black).toBe(gameRating(metrics.black));
        expect(focusAreas(null, 'white', { blunders: 0, inaccuracies: 0 })).toEqual([]);
    });
});
