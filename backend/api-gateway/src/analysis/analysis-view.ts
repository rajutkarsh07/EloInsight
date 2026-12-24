import { PrismaService } from '../prisma/prisma.service';
import { computeGameInsights, InsightMove, toWhitePerspective, winProbability } from './insights/game-insights';

/**
 * Loading a user's stored analysis, shared by the analysis controller
 * (GET /analysis/game/:gameId) and the AI coach.
 *
 * Ownership is part of the query: a game owned by someone else is
 * indistinguishable from a missing one.
 */

export type OwnedAnalysis =
    | { status: 'not_found' }
    | { status: 'not_analysed' }
    | { status: 'analysed'; view: AnalysisView; positionIds: string[] };

export type AnalysisView = ReturnType<typeof buildAnalysisView>;

type GameWithAnalysis = NonNullable<Awaited<ReturnType<typeof findGameWithAnalysis>>>;

function findGameWithAnalysis(prisma: PrismaService, gameId: string, userId: string) {
    return prisma.game.findFirst({
        where: {
            id: gameId,
            userId,
        },
        include: {
            analysis: {
                include: {
                    positionAnalyses: {
                        orderBy: { halfMove: 'asc' },
                    },
                },
            },
        },
    });
}

/**
 * The stored analysis of `gameId` if `userId` owns it. `positionIds[i]` is
 * the position_analysis row of `view.moves[i]` (move index i + 1).
 */
export async function loadOwnedAnalysis(prisma: PrismaService, gameId: string, userId: string): Promise<OwnedAnalysis> {
    const game = await findGameWithAnalysis(prisma, gameId, userId);
    if (!game) return { status: 'not_found' };
    if (!game.analysis) return { status: 'not_analysed' };
    return {
        status: 'analysed',
        view: buildAnalysisView(gameId, game as GameWithAnalysis & { analysis: NonNullable<GameWithAnalysis['analysis']> }),
        positionIds: game.analysis.positionAnalyses.map((p) => p.id),
    };
}

function buildAnalysisView(gameId: string, game: GameWithAnalysis & { analysis: NonNullable<GameWithAnalysis['analysis']> }) {
    const analysis = game.analysis;

    const metricsFor = (side: 'White' | 'Black') => ({
        accuracy: Number(analysis[`accuracy${side}`]) || 0,
        acpl: Number(analysis[`acpl${side}`]) || 0,
        blunders: analysis[`blunders${side}`],
        mistakes: analysis[`mistakes${side}`],
        inaccuracies: analysis[`inaccuracies${side}`],
        brilliantMoves: analysis[`brilliantMoves${side}`],
        goodMoves: analysis[`goodMoves${side}`],
        bookMoves: analysis[`bookMoves${side}`],
        greatMoves: analysis[`greatMoves${side}`] ?? 0,
        missedWins: analysis[`missedWins${side}`] ?? 0,
        performanceRating: analysis[`performanceRating${side}`] as number | null,
    });
    const whiteMetrics = metricsFor('White');
    const blackMetrics = metricsFor('Black');

    const insightMoves: InsightMove[] = analysis.positionAnalyses.map((pos) => ({
        halfMove: pos.halfMove,
        fen: pos.fen,
        evaluation: pos.evaluation,
        mateIn: pos.mateIn,
        classification: pos.classification.toLowerCase(),
        centipawnLoss: pos.centipawnLoss,
        playedMove: pos.playedMove,
    }));
    // Derived, server-side insights (single source of truth for clients).
    const insights = computeGameInsights(insightMoves, { white: whiteMetrics, black: blackMetrics });
    // Older analyses have no stored rating: fall back to the computed one.
    whiteMetrics.performanceRating ??= insights.gameRating.white;
    blackMetrics.performanceRating ??= insights.gameRating.black;

    return {
        gameId,
        status: 'completed' as const,
        game: {
            id: game.id,
            platform: mapPlatformToString(game.platform),
            whitePlayer: game.whitePlayer,
            blackPlayer: game.blackPlayer,
            result: mapGameResultToString(game.result),
            timeControl: game.timeControl,
            playedAt: game.playedAt.toISOString(),
            openingName: game.openingName,
            pgn: game.pgn,
        },
        whiteMetrics,
        blackMetrics,
        moves: analysis.positionAnalyses.map(pos => {
            const white = toWhitePerspective(pos.fen, pos.evaluation, pos.mateIn);
            return {
                moveNumber: pos.moveNumber,
                halfMove: pos.halfMove,
                fen: pos.fen,
                // Raw engine score of `fen`, relative to the side to move (unchanged contract).
                evaluation: pos.evaluation,
                mateIn: pos.mateIn,
                // Same score from white's perspective, and derived win probability.
                evaluationWhite: white.evaluationWhite,
                mateInWhite: white.mateInWhite,
                winProbability: winProbability(white),
                fenBefore: pos.fenBefore,
                evaluationBefore: pos.evaluationBefore,
                mateInBefore: pos.mateInBefore,
                candidateLines: pos.candidateLines ?? [],
                bestMove: pos.bestMove,
                bestMoveUci: pos.bestMoveUci, // UCI format for arrow display
                playedMove: pos.playedMove,
                playedMoveUci: pos.playedMoveUci, // UCI format for last move highlight
                classification: pos.classification.toLowerCase(),
                centipawnLoss: pos.centipawnLoss,
                isBlunder: pos.isBlunder,
                isMistake: pos.isMistake,
                isInaccuracy: pos.isInaccuracy,
                isBrilliant: pos.isBrilliant,
                isGood: pos.isGood,
                isBest: pos.isBest,
                pv: pos.pv,
                depth: pos.depth,
            };
        }),
        insights,
        analysisDepth: analysis.analysisDepth,
        engineVersion: analysis.engineVersion,
        analyzedAt: analysis.analyzedAt.toISOString(),
    };
}

function mapPlatformToString(platform: string): string {
    const platformMap: Record<string, string> = {
        CHESS_COM: 'chess.com',
        LICHESS: 'lichess',
        MANUAL: 'imported',
        GOOGLE: 'google',
    };
    return platformMap[platform] || platform.toLowerCase();
}

function mapGameResultToString(result: string): string {
    const resultMap: Record<string, string> = {
        'WHITE_WIN': '1-0',
        'BLACK_WIN': '0-1',
        'DRAW': '1/2-1/2',
        'ONGOING': '*',
    };
    return resultMap[result] || result;
}
