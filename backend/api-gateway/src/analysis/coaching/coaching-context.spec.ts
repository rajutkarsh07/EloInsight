import { HttpStatus } from '@nestjs/common';
import { AnalysisController } from '../analysis.controller';
import {
    MAX_COACHING_MOMENTS,
    MAX_LINE_PLIES,
    buildCoachingContext,
    CoachingSource,
    CoachingSourceMove,
} from './coaching-context';
import { computeGameInsights } from '../insights/game-insights';

// Fool's mate: 1. f3 e5 2. g4?? Qh4#
const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const F3 = 'rnbqkbnr/pppppppp/8/8/8/5P2/PPPPP1PP/RNBQKBNR b KQkq - 0 1';
const E5 = 'rnbqkbnr/pppp1ppp/8/4p3/8/5P2/PPPPP1PP/RNBQKBNR w KQkq - 0 2';
const G4 = 'rnbqkbnr/pppp1ppp/8/4p3/6P1/5P2/PPPPP2P/RNBQKBNR b KQkq - 0 2';
const MATE = 'rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3';

const rows = () => [
    {
        moveNumber: 1, halfMove: 1, fen: F3, evaluation: 60, mateIn: null,
        fenBefore: START, evaluationBefore: 30, mateInBefore: null, candidateLines: [],
        bestMove: 'e4', bestMoveUci: 'e2e4', playedMove: 'f3', playedMoveUci: 'f2f3',
        classification: 'INACCURACY', centipawnLoss: 90, pv: ['e7e5'], depth: 18,
        isBlunder: false, isMistake: false, isInaccuracy: true, isBrilliant: false, isGood: false, isBest: false,
    },
    {
        moveNumber: 1, halfMove: 2, fen: E5, evaluation: -50, mateIn: null,
        fenBefore: F3, evaluationBefore: 60, mateInBefore: null, candidateLines: [],
        bestMove: 'e5', bestMoveUci: 'e7e5', playedMove: 'e5', playedMoveUci: 'e7e5',
        classification: 'BEST', centipawnLoss: 0, pv: ['g2g4'], depth: 18,
        isBlunder: false, isMistake: false, isInaccuracy: false, isBrilliant: false, isGood: false, isBest: true,
    },
    {
        moveNumber: 2, halfMove: 3, fen: G4, evaluation: null, mateIn: 1,
        fenBefore: E5, evaluationBefore: -50, mateInBefore: null,
        candidateLines: [
            { rank: 1, moveUci: 'e2e4', moveSan: 'e4', evaluation: { centipawns: -40, mateIn: null, isMate: false }, pv: ['e2e4', 'b8c6', 'g1e2', 'd7d5', 'e4d5', 'd8d5', 'b1c3', 'd5d8'] },
            { rank: 2, moveUci: 'd2d4', moveSan: 'd4', evaluation: { centipawns: -60, mateIn: null, isMate: false }, pv: ['d2d4'] },
        ],
        bestMove: 'e4', bestMoveUci: 'e2e4', playedMove: 'g4', playedMoveUci: 'g2g4',
        classification: 'BLUNDER', centipawnLoss: 1000, pv: ['d8h4'], depth: 18,
        isBlunder: true, isMistake: false, isInaccuracy: false, isBrilliant: false, isGood: false, isBest: false,
    },
    {
        moveNumber: 2, halfMove: 4, fen: MATE, evaluation: null, mateIn: 0,
        fenBefore: G4, evaluationBefore: null, mateInBefore: 1, candidateLines: [],
        bestMove: 'Qh4#', bestMoveUci: 'd8h4', playedMove: 'Qh4#', playedMoveUci: 'd8h4',
        classification: 'BEST', centipawnLoss: 0, pv: [], depth: 0,
        isBlunder: false, isMistake: false, isInaccuracy: false, isBrilliant: false, isGood: false, isBest: true,
    },
];

const metrics = (blunders: number, inaccuracies: number) => ({
    accuracy: 50, acpl: 100, blunders, mistakes: 0, inaccuracies,
    brilliantMoves: 0, goodMoves: 0, bookMoves: 0, greatMoves: 0, missedWins: 0,
});

const sourceFrom = (moves: CoachingSourceMove[]): CoachingSource => {
    const insightMoves = moves.map((m) => ({ ...m, classification: m.classification }));
    const whiteMetrics = metrics(1, 1);
    const blackMetrics = metrics(0, 0);
    return {
        game: {
            id: 'game-1', whitePlayer: 'alice', blackPlayer: 'bob', result: '0-1',
            timeControl: '600', playedAt: '2026-01-01T00:00:00.000Z', openingName: "Barnes Opening",
        },
        whiteMetrics,
        blackMetrics,
        moves,
        insights: computeGameInsights(insightMoves, { white: whiteMetrics, black: blackMetrics }),
        analysisDepth: 18,
        engineVersion: 'Stockfish 17',
        analyzedAt: '2026-01-01T00:01:00.000Z',
    };
};

const lowerMoves = (): CoachingSourceMove[] =>
    rows().map((r) => ({ ...r, classification: r.classification.toLowerCase() }));

describe('buildCoachingContext', () => {
    it('describes the game, its source engine and both players', () => {
        const ctx = buildCoachingContext(sourceFrom(lowerMoves()));
        expect(ctx.version).toBe(1);
        expect(ctx.source).toEqual({ engine: 'Stockfish 17', depth: 18, analyzedAt: '2026-01-01T00:01:00.000Z' });
        expect(ctx.game).toMatchObject({ id: 'game-1', white: 'alice', black: 'bob', result: '0-1', totalPlies: 4 });
        expect(ctx.perspective).toBeNull();
        expect(ctx.players.white).toMatchObject({ name: 'alice', blunders: 1 });
        expect(ctx.players.white.phases?.opening.moves).toBe(2);
        expect(typeof ctx.players.white.gameRating).toBe('number');
    });

    it('turns the blunder into a moment with white-perspective scores and engine lines', () => {
        const ctx = buildCoachingContext(sourceFrom(lowerMoves()));
        const blunder = ctx.moments.find((m) => m.halfMove === 3)!;

        expect(blunder).toMatchObject({
            moveIndex: 3,
            side: 'white',
            classification: 'blunder',
            played: { san: 'g4', uci: 'g2g4' },
            engineBest: { san: 'e4', uci: 'e2e4' },
            fenBefore: E5,
            fenAfter: G4,
            // Stored before-score is relative to white (to move in E5); after-score is black to move, mate in 1.
            scoreBefore: { centipawns: -50, mateIn: null },
            scoreAfter: { centipawns: null, mateIn: -1 },
            winProbabilityAfter: { white: 0, draw: 0, black: 100 },
            principalVariation: ['d8h4'],
        });
        expect(blunder.reasons[0]).toBe('blunder');
        expect(blunder.candidateLines).toHaveLength(2);
        expect(blunder.candidateLines[0]).toMatchObject({ rank: 1, moveSan: 'e4', score: { centipawns: -40, mateIn: null } });
        expect(blunder.candidateLines[0].line).toHaveLength(MAX_LINE_PLIES);
    });

    it('filters moments to the coached side', () => {
        const black = buildCoachingContext(sourceFrom(lowerMoves()), 'black');
        expect(black.perspective).toBe('black');
        expect(black.moments.every((m) => m.side === 'black')).toBe(true);

        const white = buildCoachingContext(sourceFrom(lowerMoves()), 'white');
        expect(white.moments.map((m) => m.halfMove)).toContain(3);
    });

    it('caps moments, keeps the most severe, and returns them in game order', () => {
        const many: CoachingSourceMove[] = [];
        for (let i = 0; i < 30; i++) {
            const base = lowerMoves()[i % 2 === 0 ? 0 : 1];
            many.push({
                ...base,
                halfMove: i + 1,
                classification: i === 25 ? 'blunder' : 'mistake',
                centipawnLoss: i === 25 ? 400 : 150,
            });
        }
        const ctx = buildCoachingContext(sourceFrom(many));
        expect(ctx.moments.length).toBeLessThanOrEqual(MAX_COACHING_MOMENTS);
        expect(ctx.moments.map((m) => m.moveIndex)).toContain(26);
        const order = ctx.moments.map((m) => m.moveIndex);
        expect(order).toEqual([...order].sort((a, b) => a - b));
    });

    it('handles analyses stored before fen_before and candidate lines existed', () => {
        const legacy = lowerMoves().map((m) => ({ ...m, fenBefore: null, evaluationBefore: null, candidateLines: null }));
        const blunder = buildCoachingContext(sourceFrom(legacy)).moments.find((m) => m.halfMove === 3)!;
        expect(blunder.fenBefore).toBeNull();
        expect(blunder.scoreBefore).toBeNull();
        expect(blunder.candidateLines).toEqual([]);
    });
});

describe('GET /analysis/game/:gameId/coaching-context', () => {
    const OWNER = 'owner';
    let prisma: any;
    let controller: AnalysisController;
    let analysisRow: any;

    beforeEach(() => {
        analysisRow = {
            accuracyWhite: 50, accuracyBlack: 90, acplWhite: 100, acplBlack: 10,
            blundersWhite: 1, blundersBlack: 0, mistakesWhite: 0, mistakesBlack: 0,
            inaccuraciesWhite: 1, inaccuraciesBlack: 0, brilliantMovesWhite: 0, brilliantMovesBlack: 0,
            goodMovesWhite: 0, goodMovesBlack: 0, bookMovesWhite: 0, bookMovesBlack: 0,
            greatMovesWhite: 0, greatMovesBlack: 0, missedWinsWhite: 0, missedWinsBlack: 0,
            performanceRatingWhite: null, performanceRatingBlack: null,
            analysisDepth: 18, engineVersion: 'Stockfish 17', analyzedAt: new Date('2026-01-01T00:01:00Z'),
            positionAnalyses: rows(),
        };
        prisma = {
            game: {
                findFirst: jest.fn(async ({ where }) =>
                    where.id === 'game-1' && where.userId === OWNER
                        ? {
                            id: 'game-1', platform: 'MANUAL', whitePlayer: 'alice', blackPlayer: 'bob',
                            result: 'BLACK_WIN', timeControl: '600', playedAt: new Date('2026-01-01T00:00:00Z'),
                            openingName: null, pgn: '1. f3 e5 2. g4 Qh4# 0-1', analysis: analysisRow,
                        }
                        : null,
                ),
            },
        };
        controller = new AnalysisController({} as any, prisma, {} as any);
    });

    const req = (id?: string) => ({ user: id ? { id } : undefined });

    it('returns the context for the owner', async () => {
        const ctx = await controller.getCoachingContext('game-1', 'white', req(OWNER));
        expect(ctx.game).toMatchObject({ id: 'game-1', result: '0-1', totalPlies: 4 });
        expect(ctx.perspective).toBe('white');
        expect(ctx.moments.find((m) => m.halfMove === 3)?.classification).toBe('blunder');
    });

    it("returns 404 for another user's game", async () => {
        await expect(controller.getCoachingContext('game-1', undefined, req('someone-else')))
            .rejects.toMatchObject({ status: HttpStatus.NOT_FOUND });
    });

    it('returns 401 without a user', async () => {
        await expect(controller.getCoachingContext('game-1', undefined, req()))
            .rejects.toMatchObject({ status: HttpStatus.UNAUTHORIZED });
    });

    it('returns 409 when the game has not been analysed', async () => {
        prisma.game.findFirst.mockResolvedValueOnce({ id: 'game-1', analysis: null });
        await expect(controller.getCoachingContext('game-1', undefined, req(OWNER)))
            .rejects.toMatchObject({ status: HttpStatus.CONFLICT });
    });

    it('rejects an unknown side', async () => {
        await expect(controller.getCoachingContext('game-1', 'purple', req(OWNER)))
            .rejects.toMatchObject({ status: HttpStatus.BAD_REQUEST });
        expect(prisma.game.findFirst).not.toHaveBeenCalled();
    });

    it('GET game/:gameId keeps its not_analyzed response', async () => {
        prisma.game.findFirst.mockResolvedValueOnce({ id: 'game-1', analysis: null });
        await expect(controller.getGameAnalysis('game-1', req(OWNER))).resolves.toMatchObject({ status: 'not_analyzed' });
    });
});
