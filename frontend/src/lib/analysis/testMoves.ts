import type { MoveAnalysis } from '../../types/analysis';

/** Builds a MoveAnalysis with neutral defaults, for tests. */
export const makeMove = (overrides: Partial<MoveAnalysis> = {}): MoveAnalysis => ({
    moveNumber: 1,
    halfMove: 1,
    fen: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1',
    evaluation: null,
    mateIn: null,
    bestMove: 'e4',
    playedMove: 'e4',
    classification: 'best',
    centipawnLoss: 0,
    isBlunder: false,
    isMistake: false,
    isInaccuracy: false,
    isBrilliant: false,
    isGood: false,
    isBest: true,
    pv: [],
    depth: 20,
    ...overrides,
});
