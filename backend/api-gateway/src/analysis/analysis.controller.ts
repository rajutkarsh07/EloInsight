import {
    Controller,
    Get,
    Post,
    Param,
    Body,
    UseGuards,
    Query,
    Sse,
    HttpException,
    HttpStatus,
    Logger,
    Request,
} from '@nestjs/common';
import {
    ApiTags,
    ApiOperation,
    ApiResponse,
    ApiBearerAuth,
    ApiParam,
    ApiQuery,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AnalysisGrpcService, MoveClassification } from './analysis-grpc.service';
import { PrismaService } from '../prisma/prisma.service';
import {
    AnalyzePositionDto,
    AnalyzeGameDto,
    GetBestMovesDto,
    PositionAnalysisResponseDto,
    GameAnalysisResponseDto,
    BestMovesResponseDto,
    HealthCheckResponseDto,
} from './dto/analysis.dto';
import { Observable, map, catchError, of, from, switchMap } from 'rxjs';
import { validatePgnForAnalysis } from './pgn-validation';
import { AnalysisQueueService } from './analysis-queue.service';
import { ConfigService } from '@nestjs/config';
import { computeGameInsights, toWhitePerspective, winProbability, InsightMove } from './insights/game-insights';
import { buildCoachingContext, CoachingContext } from './coaching/coaching-context';

@ApiTags('analysis')
@Controller('analysis')
export class AnalysisController {
    private readonly logger = new Logger(AnalysisController.name);

    private readonly syncWaitMs: number;

    constructor(
        private readonly analysisService: AnalysisGrpcService,
        private readonly prisma: PrismaService,
        private readonly analysisQueue: AnalysisQueueService,
        config?: ConfigService,
    ) {
        this.syncWaitMs = Number(config?.get('ANALYSIS_SYNC_WAIT_MS') ?? 15 * 60_000);
    }

    // === POSITION ANALYSIS ===

    @Post('position')
    @UseGuards(JwtAuthGuard)
    @ApiBearerAuth('JWT-auth')
    @ApiOperation({ summary: 'Analyze a single chess position' })
    @ApiResponse({ status: 200, description: 'Position analyzed successfully', type: PositionAnalysisResponseDto })
    @ApiResponse({ status: 400, description: 'Invalid FEN string' })
    @ApiResponse({ status: 401, description: 'Unauthorized' })
    @ApiResponse({ status: 503, description: 'Analysis service unavailable' })
    async analyzePosition(
        @Body() dto: AnalyzePositionDto,
        @Request() req: any,
    ): Promise<PositionAnalysisResponseDto> {
        try {
            const result = await this.analysisService.analyzePosition(
                {
                    fen: dto.fen,
                    depth: dto.depth,
                    multiPv: dto.multiPv,
                    timeoutMs: dto.timeoutMs,
                },
                req.user?.id,
            );

            return this.mapPositionAnalysis(result);
        } catch (error) {
            this.handleGrpcError(error);
        }
    }

    @Post('position/stream')
    @UseGuards(JwtAuthGuard)
    @ApiBearerAuth('JWT-auth')
    @Sse()
    @ApiOperation({ summary: 'Analyze a position with streaming depth updates' })
    @ApiResponse({ status: 200, description: 'Streaming analysis updates' })
    analyzePositionStream(
        @Body() dto: AnalyzePositionDto,
        @Request() req: any,
    ): Observable<MessageEvent> {
        return this.analysisService.analyzePositionStream(
            {
                fen: dto.fen,
                depth: dto.depth,
                multiPv: dto.multiPv,
            },
            req.user?.id,
        ).pipe(
            map((analysis) => ({
                data: this.mapPositionAnalysis(analysis),
            } as MessageEvent)),
            catchError((error) => {
                this.logger.error(`Stream error: ${error.message}`);
                return of({
                    data: { error: error.message, type: error.type || 'error' },
                } as MessageEvent);
            }),
        );
    }

    // === GAME ANALYSIS ===

    @Post('game/:gameId')
    @UseGuards(JwtAuthGuard)
    @ApiBearerAuth('JWT-auth')
    @ApiOperation({ summary: 'Analyze a full chess game' })
    @ApiParam({ name: 'gameId', description: 'Game identifier' })
    @ApiQuery({ name: 'async', required: false, description: 'Run analysis asynchronously (recommended for better UX)' })
    @ApiResponse({ status: 200, description: 'Game analyzed successfully', type: GameAnalysisResponseDto })
    @ApiResponse({ status: 202, description: 'Analysis queued (async mode)' })
    @ApiResponse({ status: 400, description: 'Invalid PGN' })
    @ApiResponse({ status: 401, description: 'Unauthorized' })
    @ApiResponse({ status: 503, description: 'Analysis service unavailable' })
    async analyzeGame(
        @Param('gameId') gameId: string,
        @Body() dto: AnalyzeGameDto,
        @Query('async') asyncMode: string,
        @Request() req: any,
    ): Promise<GameAnalysisResponseDto | { status: string; message: string; gameId: string; jobId?: string }> {
        // Only the owner may analyze a game. The stored PGN is the single
        // source of truth: the client-supplied dto.pgn is ignored so a caller
        // cannot attach arbitrary analysis to a stored game.
        const game = await this.findOwnedGame(gameId, req.user?.id);
        validatePgnForAnalysis(game.pgn);

        // Both modes go through the durable queue: one job per game
        // (duplicate requests attach to the in-flight job), retried on
        // transient failures, with status tracked in AnalysisJob/Game rows.
        const enqueued = await this.analysisQueue.enqueue({
            gameId,
            userId: req.user.id,
            depth: dto.depth || 20,
            multiPv: dto.multiPv,
        });

        if (asyncMode === 'true') {
            return enqueued.deduplicated
                ? { status: 'processing', message: 'Analysis is already in progress', gameId, jobId: enqueued.analysisJobId }
                : {
                    status: 'queued',
                    message: 'Analysis has been queued. Poll GET /analysis/game/:gameId/status for progress.',
                    gameId,
                    jobId: enqueued.analysisJobId,
                };
        }

        // Synchronous mode (original contract): wait for the job and return the result.
        const result = await this.analysisQueue.waitForResult(gameId, this.syncWaitMs);
        this.logger.log(`Analysis completed and saved for game ${gameId}`);
        return this.mapGameAnalysis(result);
    }

    /**
     * Load a game only if it belongs to the given user. Returns 404 (not 403)
     * for games owned by someone else so that game IDs cannot be enumerated.
     */
    private async findOwnedGame(gameId: string, userId: string | undefined) {
        if (!userId) {
            throw new HttpException('Unauthorized', HttpStatus.UNAUTHORIZED);
        }
        const game = await this.prisma.game.findFirst({
            where: { id: gameId, userId },
        });
        if (!game) {
            throw new HttpException('Game not found', HttpStatus.NOT_FOUND);
        }
        return game;
    }

    @Get('game/:gameId/status')
    @UseGuards(JwtAuthGuard)
    @ApiBearerAuth('JWT-auth')
    @ApiOperation({ summary: 'Get analysis status for a game' })
    @ApiParam({ name: 'gameId', description: 'Game identifier' })
    @ApiResponse({ status: 200, description: 'Analysis status retrieved' })
    async getAnalysisStatus(@Param('gameId') gameId: string, @Request() req: any) {
        const game = await this.prisma.game.findFirst({
            where: {
                id: gameId,
                userId: req.user.id,
            },
            include: {
                analysis: true,
            },
        });

        if (!game) {
            throw new HttpException('Game not found', HttpStatus.NOT_FOUND);
        }

        const hasAnalysis = !!game.analysis;
        const status = game.analysisStatus || (hasAnalysis ? 'COMPLETED' : 'NOT_ANALYZED');

        return {
            gameId,
            status: status.toLowerCase(),
            hasAnalysis,
            requestedAt: game.analysisRequestedAt?.toISOString() || null,
            completedAt: hasAnalysis ? game.analysis.analyzedAt?.toISOString() : null,
            // If completed, include summary metrics
            ...(hasAnalysis && {
                summary: {
                    whiteAccuracy: Number(game.analysis.accuracyWhite) || 0,
                    blackAccuracy: Number(game.analysis.accuracyBlack) || 0,
                    totalMoves: game.analysis.totalPositions,
                    depth: game.analysis.analysisDepth,
                },
            }),
        };
    }

    @Post('game/:gameId/stream')
    @UseGuards(JwtAuthGuard)
    @ApiBearerAuth('JWT-auth')
    @Sse()
    @ApiOperation({ summary: 'Analyze a game with streaming progress updates' })
    @ApiParam({ name: 'gameId', description: 'Game identifier' })
    @ApiResponse({ status: 200, description: 'Streaming analysis progress' })
    analyzeGameStream(
        @Param('gameId') gameId: string,
        @Body() dto: AnalyzeGameDto,
        @Request() req: any,
    ): Observable<MessageEvent> {
        return from(this.findOwnedGame(gameId, req.user?.id)).pipe(
            switchMap((game) => this.analysisService.analyzeGameStream(
                {
                    gameId,
                    pgn: validatePgnForAnalysis(game.pgn),
                    depth: dto.depth,
                    includeBookMoves: dto.includeBookMoves,
                },
                req.user?.id,
            )),
            map((progress) => ({
                data: {
                    gameId: progress.gameId,
                    currentMove: progress.currentMove,
                    totalMoves: progress.totalMoves,
                    progressPercent: progress.progressPercent,
                    status: progress.status,
                    errorMessage: progress.errorMessage,
                    moveAnalysis: progress.moveAnalysis
                        ? this.mapMoveAnalysis(progress.moveAnalysis)
                        : undefined,
                },
            } as MessageEvent)),
            catchError((error) => {
                this.logger.error(`Stream error: ${error.message}`);
                const type = error instanceof HttpException
                    ? HttpStatus[error.getStatus()]
                    : error.type || 'error';
                return of({
                    data: { error: error.message, type },
                } as MessageEvent);
            }),
        );
    }

    @Get('game/:gameId')
    @UseGuards(JwtAuthGuard)
    @ApiBearerAuth('JWT-auth')
    @ApiOperation({ summary: 'Get stored game analysis' })
    @ApiParam({ name: 'gameId', description: 'Game identifier' })
    @ApiResponse({ status: 200, description: 'Analysis retrieved successfully' })
    @ApiResponse({ status: 404, description: 'Analysis not found' })
    async getGameAnalysis(@Param('gameId') gameId: string, @Request() req: any) {
        const view = await this.loadAnalysisView(gameId, req.user?.id);
        if (!view) {
            return {
                gameId,
                status: 'not_analyzed',
                message: 'Use POST /analysis/game/:gameId to request analysis',
            };
        }
        return view;
    }

    @Get('game/:gameId/coaching-context')
    @UseGuards(JwtAuthGuard)
    @ApiBearerAuth('JWT-auth')
    @ApiOperation({
        summary: 'Get the AI-coaching context for an analysed game',
        description: 'Typed, size-bounded summary of the stored Stockfish analysis for a future coaching provider. No AI is called.',
    })
    @ApiParam({ name: 'gameId', description: 'Game identifier' })
    @ApiQuery({ name: 'side', required: false, enum: ['white', 'black'], description: 'Side to coach; omit for both' })
    @ApiResponse({ status: 200, description: 'Coaching context' })
    @ApiResponse({ status: 404, description: 'Game not found' })
    @ApiResponse({ status: 409, description: 'Game not analysed yet' })
    async getCoachingContext(
        @Param('gameId') gameId: string,
        @Query('side') side: string | undefined,
        @Request() req: any,
    ): Promise<CoachingContext> {
        if (side !== undefined && side !== 'white' && side !== 'black') {
            throw new HttpException("side must be 'white' or 'black'", HttpStatus.BAD_REQUEST);
        }
        const view = await this.loadAnalysisView(gameId, req.user?.id);
        if (!view) {
            throw new HttpException('Game has not been analysed yet', HttpStatus.CONFLICT);
        }
        return buildCoachingContext(view, (side as 'white' | 'black' | undefined) ?? null);
    }

    /**
     * Stored analysis of a game owned by `userId`, in the GET game/:gameId
     * response shape. Throws 404 for unknown or foreign games; null when the
     * game has not been analysed.
     */
    private async loadAnalysisView(gameId: string, userId: string | undefined) {
        if (!userId) {
            throw new HttpException('Unauthorized', HttpStatus.UNAUTHORIZED);
        }
        // Fetch game with analysis from database
        const game = await this.prisma.game.findFirst({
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

        if (!game) {
            throw new HttpException('Game not found', HttpStatus.NOT_FOUND);
        }

        if (!game.analysis) {
            return null;
        }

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
                platform: this.mapPlatformToString(game.platform),
                whitePlayer: game.whitePlayer,
                blackPlayer: game.blackPlayer,
                result: this.mapGameResultToString(game.result),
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

    private mapPlatformToString(platform: string): string {
        const platformMap: Record<string, string> = {
            CHESS_COM: 'chess.com',
            LICHESS: 'lichess',
            MANUAL: 'imported',
            GOOGLE: 'google',
        };
        return platformMap[platform] || platform.toLowerCase();
    }

    private mapGameResultToString(result: string): string {
        const resultMap: Record<string, string> = {
            'WHITE_WIN': '1-0',
            'BLACK_WIN': '0-1',
            'DRAW': '1/2-1/2',
            'ONGOING': '*',
        };
        return resultMap[result] || result;
    }

    // === BEST MOVES ===

    @Post('best-moves')
    @UseGuards(JwtAuthGuard)
    @ApiBearerAuth('JWT-auth')
    @ApiOperation({ summary: 'Get best moves for a position (MultiPV)' })
    @ApiResponse({ status: 200, description: 'Best moves retrieved', type: BestMovesResponseDto })
    @ApiResponse({ status: 400, description: 'Invalid FEN string' })
    @ApiResponse({ status: 401, description: 'Unauthorized' })
    async getBestMoves(
        @Body() dto: GetBestMovesDto,
        @Request() req: any,
    ): Promise<BestMovesResponseDto> {
        try {
            const result = await this.analysisService.getBestMoves(
                {
                    fen: dto.fen,
                    count: dto.count,
                    depth: dto.depth,
                },
                req.user?.id,
            );

            return {
                fen: result.fen,
                depth: result.depth,
                moves: result.moves.map((m) => ({
                    rank: m.rank,
                    moveUci: m.moveUci,
                    moveSan: m.moveSan,
                    evaluation: this.mapEvaluation(m.evaluation),
                    pv: m.pv,
                })),
            };
        } catch (error) {
            this.handleGrpcError(error);
        }
    }

    // === HEALTH CHECK ===

    @Get('health')
    @ApiOperation({ summary: 'Check analysis service health' })
    @ApiResponse({ status: 200, description: 'Health status', type: HealthCheckResponseDto })
    async healthCheck(): Promise<HealthCheckResponseDto> {
        const health = await this.analysisService.healthCheck();
        return health;
    }

    // === HELPER METHODS ===

    private mapPositionAnalysis(result: any): PositionAnalysisResponseDto {
        const evaluation = this.mapEvaluation(result.evaluation);
        const white = toWhitePerspective(
            result.fen || '',
            evaluation.isMate ? null : evaluation.centipawns ?? null,
            evaluation.isMate ? evaluation.mateIn ?? null : null,
        );
        return {
            fen: result.fen,
            depth: result.depth,
            evaluation,
            // Additive: same score from white's perspective plus win probability,
            // so clients never re-derive perspective or probabilities.
            evaluationWhite: white.evaluationWhite,
            mateInWhite: white.mateInWhite,
            winProbability: winProbability(white),
            bestMove: result.bestMove,
            pv: result.pv || [],
            nodes: Number(result.nodes) || 0,
            nps: Number(result.nps) || 0,
            timeMs: Number(result.timeMs) || 0,
        };
    }

    private mapGameAnalysis(result: any): GameAnalysisResponseDto {
        return {
            gameId: result.gameId,
            moves: (result.moves || []).map((m: any) => this.mapMoveAnalysis(m)),
            whiteMetrics: this.mapMetrics(result.whiteMetrics),
            blackMetrics: this.mapMetrics(result.blackMetrics),
            totalTimeMs: Number(result.totalTimeMs) || 0,
            engineVersion: result.engineVersion || 'unknown',
        };
    }

    private mapMoveAnalysis(move: any) {
        return {
            moveNumber: move.moveNumber,
            ply: move.ply,
            color: move.color,
            playedMove: move.playedMove,
            playedMoveUci: move.playedMoveUci,
            bestMove: move.bestMove,
            bestMoveUci: move.bestMoveUci,
            fenBefore: move.fenBefore,
            fenAfter: move.fenAfter,
            evalBefore: move.evalBefore ? this.mapEvaluation(move.evalBefore) : undefined,
            evalAfter: move.evalAfter ? this.mapEvaluation(move.evalAfter) : undefined,
            centipawnLoss: move.centipawnLoss,
            classification: this.mapClassification(move.classification),
            pv: move.pv || [],
            depth: move.depth,
            candidateLines: (move.candidateLines || []).map((l: any) => ({
                rank: l.rank,
                moveUci: l.moveUci,
                moveSan: l.moveSan,
                evaluation: this.mapEvaluation(l.evaluation),
                pv: l.pv || [],
            })),
        };
    }

    private mapMetrics(metrics: any) {
        if (!metrics) {
            return {
                accuracy: 0,
                acpl: 0,
                blunders: 0,
                mistakes: 0,
                inaccuracies: 0,
                goodMoves: 0,
                excellentMoves: 0,
                bestMoves: 0,
                brilliantMoves: 0,
                bookMoves: 0,
                totalMoves: 0,
                performanceRating: 0,
                greatMoves: 0,
                missedWins: 0,
            };
        }
        return {
            accuracy: metrics.accuracy || 0,
            acpl: metrics.acpl || 0,
            blunders: metrics.blunders || 0,
            mistakes: metrics.mistakes || 0,
            inaccuracies: metrics.inaccuracies || 0,
            goodMoves: metrics.goodMoves || 0,
            excellentMoves: metrics.excellentMoves || 0,
            bestMoves: metrics.bestMoves || 0,
            brilliantMoves: metrics.brilliantMoves || 0,
            bookMoves: metrics.bookMoves || 0,
            totalMoves: metrics.totalMoves || 0,
            performanceRating: metrics.performanceRating || 0,
            greatMoves: metrics.greatMoves || 0,
            missedWins: metrics.missedWins || 0,
        };
    }

    private mapEvaluation(eval_: any) {
        if (!eval_) {
            return { isMate: false };
        }
        return {
            centipawns: eval_.centipawns,
            mateIn: eval_.mateIn,
            isMate: eval_.isMate || false,
        };
    }

    private mapClassification(classification: MoveClassification | number): string {
        const classMap: Record<number, string> = {
            0: 'unknown',
            1: 'brilliant',
            2: 'great',
            3: 'best',
            4: 'excellent',
            5: 'good',
            6: 'book',
            7: 'normal',
            8: 'inaccuracy',
            9: 'mistake',
            10: 'blunder',
            11: 'missed_win',
        };
        return classMap[classification] || 'unknown';
    }

    private handleGrpcError(error: any): never {
        this.logger.error(`Controller error: ${JSON.stringify(error)}`);

        const statusMap: Record<string, HttpStatus> = {
            BadRequest: HttpStatus.BAD_REQUEST,
            NotFound: HttpStatus.NOT_FOUND,
            ServiceUnavailable: HttpStatus.SERVICE_UNAVAILABLE,
            Timeout: HttpStatus.GATEWAY_TIMEOUT,
            TooManyRequests: HttpStatus.TOO_MANY_REQUESTS,
            InternalError: HttpStatus.INTERNAL_SERVER_ERROR,
        };

        const status = statusMap[error.type] || HttpStatus.INTERNAL_SERVER_ERROR;
        throw new HttpException(
            {
                statusCode: status,
                message: error.message || 'Analysis service error',
                error: error.type || 'Error',
            },
            status,
        );
    }
}
