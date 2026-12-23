import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { Evaluation, GameAnalysis, MoveAnalysis, MoveClassification } from './analysis-grpc.service';
import { gameRating } from './insights/game-insights';

const CLASSIFICATION_ENUM: Record<number, string> = {
    [MoveClassification.BRILLIANT]: 'BRILLIANT',
    [MoveClassification.GREAT]: 'GREAT',
    [MoveClassification.BEST]: 'BEST',
    [MoveClassification.EXCELLENT]: 'EXCELLENT',
    [MoveClassification.GOOD]: 'GOOD',
    [MoveClassification.BOOK]: 'BOOK',
    [MoveClassification.NORMAL]: 'NORMAL',
    [MoveClassification.INACCURACY]: 'INACCURACY',
    [MoveClassification.MISTAKE]: 'MISTAKE',
    [MoveClassification.BLUNDER]: 'BLUNDER',
    [MoveClassification.MISSED_WIN]: 'MISSED_WIN',
};

export function classificationToEnum(classification: number): string {
    return CLASSIFICATION_ENUM[classification] || 'NORMAL';
}

function evalCentipawns(e?: Evaluation): number | null {
    if (!e || e.isMate) return null;
    return e.centipawns ?? null;
}

function evalMateIn(e?: Evaluation): number | null {
    if (!e || !e.isMate) return null;
    return e.mateIn ?? null;
}

/**
 * Persists engine output. All writes for one analysis happen in a single
 * transaction so a failure can never leave a game with a partially replaced
 * set of positions.
 */
@Injectable()
export class AnalysisPersistenceService {
    constructor(private readonly prisma: PrismaService) { }

    async saveGameAnalysis(gameId: string, result: GameAnalysis, depth: number) {
        const white: any = result.whiteMetrics || {};
        const black: any = result.blackMetrics || {};

        const analysisData = {
            accuracyWhite: white.accuracy || 0,
            accuracyBlack: black.accuracy || 0,
            acplWhite: white.acpl || 0,
            acplBlack: black.acpl || 0,
            blundersWhite: white.blunders || 0,
            blundersBlack: black.blunders || 0,
            mistakesWhite: white.mistakes || 0,
            mistakesBlack: black.mistakes || 0,
            inaccuraciesWhite: white.inaccuracies || 0,
            inaccuraciesBlack: black.inaccuracies || 0,
            brilliantMovesWhite: white.brilliantMoves || 0,
            brilliantMovesBlack: black.brilliantMoves || 0,
            goodMovesWhite: white.goodMoves || 0,
            goodMovesBlack: black.goodMoves || 0,
            bookMovesWhite: white.bookMoves || 0,
            bookMovesBlack: black.bookMoves || 0,
            greatMovesWhite: white.greatMoves || 0,
            greatMovesBlack: black.greatMoves || 0,
            missedWinsWhite: white.missedWins || 0,
            missedWinsBlack: black.missedWins || 0,
            // The engine does not compute a rating; store the "played like"
            // game rating so the dashboard and analysis viewer agree.
            performanceRatingWhite: white.performanceRating || gameRating(this.ratingInput(white)),
            performanceRatingBlack: black.performanceRating || gameRating(this.ratingInput(black)),
            analysisDepth: depth,
            engineVersion: result.engineVersion || null,
            totalPositions: result.moves?.length || 0,
            analyzedAt: new Date(),
        };

        return this.prisma.$transaction(async (tx) => {
            const analysis = await tx.analysis.upsert({
                where: { gameId },
                update: analysisData,
                create: { gameId, ...analysisData },
            });

            await tx.positionAnalysis.deleteMany({ where: { analysisId: analysis.id } });

            const moves = result.moves || [];
            if (moves.length > 0) {
                await tx.positionAnalysis.createMany({
                    data: moves.map((move) => this.toPositionRow(analysis.id, move)),
                });
            }

            await tx.game.update({
                where: { id: gameId },
                data: { analysisStatus: 'COMPLETED' },
            });

            return analysis;
        });
    }

    private ratingInput(m: any) {
        return {
            accuracy: m.accuracy || 0,
            brilliantMoves: m.brilliantMoves || 0,
            goodMoves: m.goodMoves || 0,
            inaccuracies: m.inaccuracies || 0,
            mistakes: m.mistakes || 0,
            blunders: m.blunders || 0,
        };
    }

    private toPositionRow(analysisId: string, move: MoveAnalysis): Prisma.PositionAnalysisCreateManyInput {
        const c = move.classification;
        return {
            analysisId,
            moveNumber: move.moveNumber,
            halfMove: move.ply,
            fen: move.fenAfter || move.fenBefore,
            fenBefore: move.fenBefore || null,
            evaluation: evalCentipawns(move.evalAfter),
            mateIn: evalMateIn(move.evalAfter),
            evaluationBefore: evalCentipawns(move.evalBefore),
            mateInBefore: evalMateIn(move.evalBefore),
            bestMove: move.bestMove || '',
            bestMoveUci: move.bestMoveUci || null,
            playedMove: move.playedMove,
            playedMoveUci: move.playedMoveUci || null,
            isBlunder: c === MoveClassification.BLUNDER,
            isMistake: c === MoveClassification.MISTAKE,
            isInaccuracy: c === MoveClassification.INACCURACY,
            isBrilliant: c === MoveClassification.BRILLIANT,
            isGood: c === MoveClassification.GOOD,
            isBook: c === MoveClassification.BOOK,
            isBest: c === MoveClassification.BEST,
            classification: classificationToEnum(c) as any,
            centipawnLoss: move.centipawnLoss ?? null,
            pv: move.pv || [],
            depth: move.depth,
            candidateLines: (move.candidateLines || []).map((l) => ({
                rank: l.rank,
                moveUci: l.moveUci,
                moveSan: l.moveSan,
                evaluation: {
                    centipawns: evalCentipawns(l.evaluation),
                    mateIn: evalMateIn(l.evaluation),
                    isMate: !!l.evaluation?.isMate,
                },
                pv: l.pv || [],
            })),
        };
    }
}
