import { HttpException, HttpStatus } from '@nestjs/common';
import { firstValueFrom, of, toArray } from 'rxjs';
import { AnalysisController } from './analysis.controller';

/**
 * Authorization boundary tests for game analysis endpoints.
 * Prisma and the gRPC client are mocked; we assert on what reaches them.
 */
describe('AnalysisController – game analysis authorization', () => {
    const OWNER = 'owner-user-id';
    const ATTACKER = 'attacker-user-id';
    const GAME_ID = 'game-1';
    const STORED_PGN = '1. e4 e5 2. Nf3 Nc6 1-0';

    const storedGame = {
        id: GAME_ID,
        userId: OWNER,
        pgn: STORED_PGN,
        analysisStatus: 'PENDING',
    };

    let prisma: any;
    let grpc: any;
    let queue: any;
    let controller: AnalysisController;

    const grpcResult = {
        gameId: GAME_ID,
        moves: [],
        whiteMetrics: {},
        blackMetrics: {},
        totalTimeMs: 1,
        engineVersion: 'Stockfish 17',
    };

    beforeEach(() => {
        prisma = {
            game: {
                // Emulates the WHERE clause so ownership is actually enforced by the query.
                findFirst: jest.fn(async ({ where }) =>
                    where.id === storedGame.id && where.userId === storedGame.userId
                        ? { ...storedGame }
                        : null,
                ),
                findUnique: jest.fn(async () => ({ ...storedGame })),
                update: jest.fn(async () => ({})),
            },
            analysis: { upsert: jest.fn(async () => ({ id: 'analysis-1' })) },
            positionAnalysis: {
                deleteMany: jest.fn(async () => ({})),
                createMany: jest.fn(async () => ({})),
            },
        };
        grpc = {
            analyzeGame: jest.fn(async () => grpcResult),
            analyzeGameStream: jest.fn(() =>
                of({ gameId: GAME_ID, currentMove: 1, totalMoves: 1, progressPercent: 100, status: 'COMPLETED' }),
            ),
        };
        queue = {
            enqueue: jest.fn(async () => ({ jobId: `analysis-${GAME_ID}`, analysisJobId: 'job-row-1', deduplicated: false })),
            waitForResult: jest.fn(async () => grpcResult),
        };
        controller = new AnalysisController(grpc, prisma, queue);
    });

    const reqFor = (userId?: string) => ({ user: userId ? { id: userId } : undefined });

    describe('POST /analysis/game/:gameId', () => {
        it("returns 404 and does not call the engine for another user's game", async () => {
            await expect(
                controller.analyzeGame(GAME_ID, { depth: 18 } as any, undefined as any, reqFor(ATTACKER)),
            ).rejects.toMatchObject({ status: HttpStatus.NOT_FOUND });

            expect(prisma.game.findFirst).toHaveBeenCalledWith({
                where: { id: GAME_ID, userId: ATTACKER },
            });
            expect(prisma.game.findUnique).not.toHaveBeenCalled();
            expect(prisma.game.update).not.toHaveBeenCalled();
            expect(queue.enqueue).not.toHaveBeenCalled();
            expect(grpc.analyzeGame).not.toHaveBeenCalled();
        });

        it('rejects async mode for a non-owner without changing game status', async () => {
            await expect(
                controller.analyzeGame(GAME_ID, {} as any, 'true', reqFor(ATTACKER)),
            ).rejects.toBeInstanceOf(HttpException);
            expect(prisma.game.update).not.toHaveBeenCalled();
            expect(queue.enqueue).not.toHaveBeenCalled();
        });

        it('returns 401 when no user is attached to the request', async () => {
            await expect(
                controller.analyzeGame(GAME_ID, {} as any, undefined as any, reqFor()),
            ).rejects.toMatchObject({ status: HttpStatus.UNAUTHORIZED });
            expect(prisma.game.findFirst).not.toHaveBeenCalled();
        });

        it('enqueues the owner game without forwarding a client-supplied PGN (sync mode waits)', async () => {
            const res: any = await controller.analyzeGame(
                GAME_ID,
                { pgn: '1. d4 d5 2. c4 *', depth: 18, multiPv: 3 } as any,
                undefined as any,
                reqFor(OWNER),
            );
            expect(queue.enqueue).toHaveBeenCalledWith({ gameId: GAME_ID, userId: OWNER, depth: 18, multiPv: 3 });
            // The job reads the stored PGN itself; nothing from the request body is passed as PGN.
            expect(JSON.stringify(queue.enqueue.mock.calls[0][0])).not.toContain('d4');
            expect(queue.waitForResult).toHaveBeenCalledWith(GAME_ID, expect.any(Number));
            expect(res.gameId).toBe(GAME_ID);
        });

        it('async mode returns queued, or processing for a duplicate request', async () => {
            const first: any = await controller.analyzeGame(GAME_ID, {} as any, 'true', reqFor(OWNER));
            expect(first).toMatchObject({ status: 'queued', gameId: GAME_ID, jobId: 'job-row-1' });
            expect(queue.waitForResult).not.toHaveBeenCalled();

            queue.enqueue.mockResolvedValueOnce({ jobId: 'x', analysisJobId: 'job-row-1', deduplicated: true });
            const second: any = await controller.analyzeGame(GAME_ID, {} as any, 'true', reqFor(OWNER));
            expect(second).toMatchObject({ status: 'processing', jobId: 'job-row-1' });
        });

        it('rejects a stored game whose PGN has no moves before calling the engine', async () => {
            prisma.game.findFirst.mockResolvedValueOnce({ ...storedGame, pgn: '[Event "x"]\n\n*' });
            await expect(
                controller.analyzeGame(GAME_ID, {} as any, undefined as any, reqFor(OWNER)),
            ).rejects.toMatchObject({ status: HttpStatus.BAD_REQUEST });
            expect(queue.enqueue).not.toHaveBeenCalled();
        });
    });

    describe('POST /analysis/game/:gameId/stream', () => {
        it("emits an error event and never streams another user's game", async () => {
            const events = await firstValueFrom(
                controller.analyzeGameStream(GAME_ID, {} as any, reqFor(ATTACKER)).pipe(toArray()),
            );
            expect(grpc.analyzeGameStream).not.toHaveBeenCalled();
            expect(events).toHaveLength(1);
            expect((events[0] as any).data).toMatchObject({ type: 'NOT_FOUND' });
        });

        it('streams the stored PGN for the owner', async () => {
            const events = await firstValueFrom(
                controller.analyzeGameStream(GAME_ID, { pgn: 'ignored' } as any, reqFor(OWNER)).pipe(toArray()),
            );
            expect(grpc.analyzeGameStream).toHaveBeenCalledTimes(1);
            expect(grpc.analyzeGameStream.mock.calls[0][0].pgn).toBe(STORED_PGN);
            expect((events[0] as any).data).toMatchObject({ gameId: GAME_ID, progressPercent: 100 });
        });
    });

    describe('GET endpoints stay owner-scoped', () => {
        it('status lookup filters by the requesting user', async () => {
            await expect(controller.getAnalysisStatus(GAME_ID, reqFor(ATTACKER))).rejects.toMatchObject({
                status: HttpStatus.NOT_FOUND,
            });
        });
    });
});
