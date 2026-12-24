import { CoachingContext, CoachingMoment, CoachingPlayerSummary } from '../../../analysis/coaching/coaching-context';

export const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
// Fool's mate: 1. f3 e5 2. g4?? Qh4#
export const F3 = 'rnbqkbnr/pppppppp/8/8/8/5P2/PPPPP1PP/RNBQKBNR b KQkq - 0 1';
export const E5 = 'rnbqkbnr/pppp1ppp/8/4p3/8/5P2/PPPPP1PP/RNBQKBNR w KQkq - 0 2';
export const G4 = 'rnbqkbnr/pppp1ppp/8/4p3/6P1/5P2/PPPPP2P/RNBQKBNR b KQkq - 0 2';
export const MATE = 'rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3';
// 1. e4 e5 2. Nf3 d6 3. Ng5? (the knight hangs to Qxg5)
export const BEFORE_NG5 = 'rnbqkbnr/ppp2ppp/3p4/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 0 3';
export const AFTER_NG5 = 'rnbqkbnr/ppp2ppp/3p4/4p1N1/4P3/8/PPPP1PPP/RNBQKB1R b KQkq - 1 3';

export const PERSONAL = {
    white: 'alice_the_great',
    black: 'bob_secret_handle',
    gameId: 'game-9f8e7d6c',
    opening: 'Barnes Opening: Fool Mate Variation',
};

const player = (name: string, gameRating: number): CoachingPlayerSummary => ({
    name, accuracy: 40, acpl: 120, blunders: 1, mistakes: 0, inaccuracies: 1, missedWins: 0,
    brilliantMoves: 0, greatMoves: 0, gameRating, ratingDescription: 'Beginner', focusAreas: [], phases: null,
});

export const g4Blunder = (): CoachingMoment => ({
    moveIndex: 3,
    halfMove: 3,
    moveNumber: 2,
    side: 'white',
    reasons: ['blunder', 'key_moment'],
    classification: 'blunder',
    centipawnLoss: 1000,
    played: { san: 'g4', uci: 'g2g4' },
    engineBest: { san: 'e4', uci: 'e2e4' },
    fenBefore: E5,
    fenAfter: G4,
    scoreBefore: { centipawns: -50, mateIn: null },
    scoreAfter: { centipawns: null, mateIn: -1 },
    winProbabilityAfter: { white: 0, draw: 0, black: 100 },
    principalVariation: ['d8h4'],
    candidateLines: [
        { rank: 1, moveSan: 'e4', moveUci: 'e2e4', score: { centipawns: -40, mateIn: null }, line: ['e2e4', 'b8c6', 'g1e2', 'd7d5', 'e4d5', 'd8d5'] },
        { rank: 2, moveSan: 'd4', moveUci: 'd2d4', score: { centipawns: -60, mateIn: null }, line: ['d2d4'] },
    ],
});

export const qh4Mate = (): CoachingMoment => ({
    moveIndex: 4,
    halfMove: 4,
    moveNumber: 2,
    side: 'black',
    reasons: ['key_moment'],
    classification: 'best',
    centipawnLoss: 0,
    played: { san: 'Qh4#', uci: 'd8h4' },
    engineBest: { san: 'Qh4#', uci: 'd8h4' },
    fenBefore: G4,
    fenAfter: MATE,
    scoreBefore: { centipawns: null, mateIn: -1 },
    scoreAfter: { centipawns: null, mateIn: 0 },
    winProbabilityAfter: { white: 0, draw: 0, black: 100 },
    principalVariation: [],
    candidateLines: [],
});

export const ng5Mistake = (): CoachingMoment => ({
    moveIndex: 5,
    halfMove: 5,
    moveNumber: 3,
    side: 'white',
    reasons: ['mistake'],
    classification: 'mistake',
    centipawnLoss: 280,
    played: { san: 'Ng5', uci: 'f3g5' },
    engineBest: { san: 'Bc4', uci: 'f1c4' },
    fenBefore: BEFORE_NG5,
    fenAfter: AFTER_NG5,
    scoreBefore: { centipawns: 40, mateIn: null },
    scoreAfter: { centipawns: -240, mateIn: null },
    winProbabilityAfter: { white: 20, draw: 10, black: 70 },
    principalVariation: ['d8g5', 'd2d4'],
    candidateLines: [
        { rank: 1, moveSan: 'Bc4', moveUci: 'f1c4', score: { centipawns: 40, mateIn: null }, line: ['f1c4', 'g8f6'] },
    ],
});

export function makeContext(moments: CoachingMoment[], whiteRating = 900, blackRating = 1500): CoachingContext {
    return {
        version: 1,
        source: { engine: 'Stockfish 17', depth: 18, analyzedAt: '2026-01-01T00:00:00.000Z' },
        game: {
            id: PERSONAL.gameId, white: PERSONAL.white, black: PERSONAL.black, result: '0-1',
            timeControl: '600', openingName: PERSONAL.opening, playedAt: '2026-01-01T00:00:00.000Z', totalPlies: 6,
        },
        perspective: null,
        players: { white: player(PERSONAL.white, whiteRating), black: player(PERSONAL.black, blackRating) },
        moments,
    };
}
