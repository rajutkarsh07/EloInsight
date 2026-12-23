import { AnalysisPersistenceService } from './analysis-persistence.service';
import { MoveClassification } from './analysis-grpc.service';
import { gameRating } from './insights/game-insights';

describe('AnalysisPersistenceService.saveGameAnalysis', () => {
    const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    const AFTER_E4 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';

    function setup(failCreateMany = false) {
        const tx = {
            analysis: { upsert: jest.fn(async () => ({ id: 'analysis-1' })) },
            positionAnalysis: {
                deleteMany: jest.fn(async () => ({})),
                createMany: jest.fn(async () => {
                    if (failCreateMany) throw new Error('db down');
                    return {};
                }),
            },
            game: { update: jest.fn(async () => ({})) },
        };
        const prisma = { $transaction: jest.fn(async (fn: any) => fn(tx)) };
        return { tx, prisma, svc: new AnalysisPersistenceService(prisma as any) };
    }

    const result: any = {
        gameId: 'g1',
        engineVersion: 'Stockfish 17',
        whiteMetrics: { accuracy: 91, acpl: 12, blunders: 0, mistakes: 1, inaccuracies: 1, brilliantMoves: 1, goodMoves: 3, bookMoves: 2, greatMoves: 1, missedWins: 0, performanceRating: 0 },
        blackMetrics: { accuracy: 70, acpl: 60, blunders: 2, missedWins: 1, performanceRating: 0 },
        moves: [
            {
                moveNumber: 1,
                ply: 0,
                playedMove: 'e4',
                playedMoveUci: 'e2e4',
                bestMove: 'e4',
                bestMoveUci: 'e2e4',
                fenBefore: START,
                fenAfter: AFTER_E4,
                evalBefore: { centipawns: 25, isMate: false },
                evalAfter: { mateIn: 3, isMate: true },
                centipawnLoss: 0,
                classification: MoveClassification.GREAT,
                pv: ['e2e4', 'e7e5'],
                depth: 20,
                candidateLines: [
                    { rank: 1, moveUci: 'e2e4', moveSan: 'e4', evaluation: { centipawns: 25, isMate: false }, pv: ['e2e4'] },
                    { rank: 2, moveUci: 'd2d4', moveSan: 'd4', evaluation: { mateIn: -2, isMate: true }, pv: ['d2d4'] },
                ],
            },
        ],
    };

    it('writes analysis, positions and game status in one transaction', async () => {
        const { tx, prisma, svc } = setup();
        await svc.saveGameAnalysis('g1', result, 20);

        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        expect(tx.positionAnalysis.deleteMany).toHaveBeenCalledWith({ where: { analysisId: 'analysis-1' } });
        expect(tx.game.update).toHaveBeenCalledWith({ where: { id: 'g1' }, data: { analysisStatus: 'COMPLETED' } });

        const data = (tx.analysis.upsert.mock.calls[0] as any)[0].create;
        expect(data).toMatchObject({ greatMovesWhite: 1, missedWinsBlack: 1, engineVersion: 'Stockfish 17', totalPositions: 1, analysisDepth: 20 });
        // The engine does not produce a rating; the game rating is stored instead of 0/null.
        expect(data.performanceRatingWhite).toBe(gameRating({ accuracy: 91, brilliantMoves: 1, goodMoves: 3, inaccuracies: 1, mistakes: 1, blunders: 0 }));
    });

    it('stores the position before and after each move with consistent evaluations', async () => {
        const { tx, svc } = setup();
        await svc.saveGameAnalysis('g1', result, 20);
        const [row] = (tx.positionAnalysis.createMany.mock.calls[0] as any)[0].data;

        expect(row).toMatchObject({
            halfMove: 0,
            fen: AFTER_E4,
            fenBefore: START,
            evaluation: null,
            mateIn: 3,
            evaluationBefore: 25,
            mateInBefore: null,
            classification: 'GREAT',
            isBest: false,
            isBlunder: false,
        });
        expect(row.candidateLines).toEqual([
            { rank: 1, moveUci: 'e2e4', moveSan: 'e4', evaluation: { centipawns: 25, mateIn: null, isMate: false }, pv: ['e2e4'] },
            { rank: 2, moveUci: 'd2d4', moveSan: 'd4', evaluation: { centipawns: null, mateIn: -2, isMate: true }, pv: ['d2d4'] },
        ]);
    });

    it('propagates failures (transaction rolls back; nothing reports success)', async () => {
        const { tx, svc } = setup(true);
        await expect(svc.saveGameAnalysis('g1', result, 20)).rejects.toThrow('db down');
        expect(tx.game.update).not.toHaveBeenCalled();
    });
});
