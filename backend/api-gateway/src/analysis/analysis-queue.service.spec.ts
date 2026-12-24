import { Queue } from 'bullmq';
import IORedis from 'ioredis';
import { AnalysisQueueService } from './analysis-queue.service';

/**
 * In-memory stand-in for the Prisma models the queue touches, so job state
 * transitions can be asserted precisely.
 */
function createFakePrisma(game: { id: string; userId: string; pgn: string }) {
    const jobs = new Map<string, any>();
    const games = new Map<string, any>([[game.id, { ...game, analysisStatus: 'PENDING' }]]);
    let seq = 0;
    return {
        jobs,
        games,
        analysisJob: {
            create: jest.fn(async ({ data }) => {
                const row = { id: `row-${++seq}`, retryCount: 0, errorMessage: null, createdAt: new Date(), ...data };
                jobs.set(row.id, row);
                return { ...row };
            }),
            findUnique: jest.fn(async ({ where }) => (jobs.has(where.id) ? { ...jobs.get(where.id) } : null)),
            findFirst: jest.fn(async ({ where }) =>
                [...jobs.values()].reverse().find((j) => j.gameId === where.gameId && where.status.in.includes(j.status)) ?? null,
            ),
            update: jest.fn(async ({ where, data }) => {
                const row = jobs.get(where.id);
                if (!row) throw new Error('P2025 record not found');
                Object.assign(row, data);
                return { ...row };
            }),
            delete: jest.fn(async ({ where }) => jobs.delete(where.id)),
        },
        game: {
            findFirst: jest.fn(async ({ where }) => {
                const g = games.get(where.id);
                return g && g.userId === where.userId ? { ...g } : null;
            }),
            update: jest.fn(async ({ where, data }) => Object.assign(games.get(where.id), data)),
        },
        analysis: { findUnique: jest.fn(async () => null) },
    };
}

const GAME = { id: '11111111-2222-3333-4444-555555555555', userId: 'user-1', pgn: '1. e4 e5 2. Nf3 Nc6 *' };
const RESULT = { gameId: GAME.id, moves: [{ ply: 0 }, { ply: 1 }], whiteMetrics: {}, blackMetrics: {}, totalTimeMs: 1, engineVersion: 'SF' } as any;

function makeService(env: Record<string, string | undefined>, grpc: any, prisma: any, persistence: any) {
    const config = { get: jest.fn((k: string, d?: any) => env[k] ?? d) };
    return new AnalysisQueueService(config as any, prisma, grpc, persistence);
}

describe('AnalysisQueueService.runAnalysis (unit)', () => {
    let prisma: ReturnType<typeof createFakePrisma>;
    let persistence: any;

    beforeEach(() => {
        prisma = createFakePrisma(GAME);
        persistence = { saveGameAnalysis: jest.fn(async () => ({})) };
    });

    const newRow = () => prisma.analysisJob.create({ data: { gameId: GAME.id, userId: GAME.userId, depth: 18, status: 'QUEUED' } });

    it('analyzes the STORED pgn, persists the result and marks the job completed', async () => {
        const grpc = { analyzeGame: jest.fn(async () => RESULT) };
        const svc = makeService({}, grpc, prisma, persistence);
        const row = await newRow();

        await expect(svc.runAnalysis({ gameId: GAME.id, userId: GAME.userId, depth: 18, analysisJobId: row.id }, 0, 3)).resolves.toBe(RESULT);

        expect(grpc.analyzeGame).toHaveBeenCalledWith({ gameId: GAME.id, pgn: GAME.pgn, depth: 18, multiPv: undefined }, GAME.userId);
        expect(persistence.saveGameAnalysis).toHaveBeenCalledWith(GAME.id, RESULT, 18);
        expect(prisma.jobs.get(row.id)).toMatchObject({ status: 'COMPLETED', totalPositions: 2, retryCount: 0 });
    });

    it('keeps the job QUEUED with the error after a non-final failed attempt', async () => {
        const grpc = { analyzeGame: jest.fn(async () => { throw { type: 'ServiceUnavailable', message: 'engine down' }; }) };
        const svc = makeService({}, grpc, prisma, persistence);
        const row = await newRow();

        await expect(svc.runAnalysis({ gameId: GAME.id, userId: GAME.userId, depth: 18, analysisJobId: row.id }, 0, 3)).rejects.toThrow('engine down');
        expect(prisma.jobs.get(row.id)).toMatchObject({ status: 'QUEUED', retryCount: 1, errorMessage: 'engine down' });
        expect(prisma.games.get(GAME.id).analysisStatus).toBe('QUEUED');
    });

    it('marks job and game FAILED on the last attempt', async () => {
        const grpc = { analyzeGame: jest.fn(async () => { throw { type: 'Timeout', message: 'timed out' }; }) };
        const svc = makeService({}, grpc, prisma, persistence);
        const row = await newRow();

        await expect(svc.runAnalysis({ gameId: GAME.id, userId: GAME.userId, depth: 18, analysisJobId: row.id }, 2, 3)).rejects.toThrow();
        expect(prisma.jobs.get(row.id)).toMatchObject({ status: 'FAILED', retryCount: 3 });
        expect(prisma.games.get(GAME.id).analysisStatus).toBe('FAILED');
        expect(persistence.saveGameAnalysis).not.toHaveBeenCalled();
    });

    it('fails immediately (no retry) when the engine rejects the PGN', async () => {
        const grpc = { analyzeGame: jest.fn(async () => { throw { type: 'BadRequest', message: 'illegal move' }; }) };
        const svc = makeService({}, grpc, prisma, persistence);
        const row = await newRow();

        await expect(svc.runAnalysis({ gameId: GAME.id, userId: GAME.userId, depth: 18, analysisJobId: row.id }, 0, 3)).rejects.toMatchObject({
            name: 'UnrecoverableError',
        });
        expect(prisma.jobs.get(row.id)).toMatchObject({ status: 'FAILED' });
    });

    it('refuses to analyze a game that does not belong to the job user', async () => {
        const grpc = { analyzeGame: jest.fn() };
        const svc = makeService({}, grpc, prisma, persistence);
        const row = await newRow();

        await expect(svc.runAnalysis({ gameId: GAME.id, userId: 'someone-else', depth: 18, analysisJobId: row.id }, 0, 3)).rejects.toThrow('Game not found');
        expect(grpc.analyzeGame).not.toHaveBeenCalled();
    });

    it('discards the result when the job was cancelled while running', async () => {
        const svc = makeService({}, null as any, prisma, persistence);
        const row = await newRow();
        (svc as any).grpc = {
            analyzeGame: jest.fn(async () => {
                prisma.jobs.get(row.id).status = 'CANCELLED';
                return RESULT;
            }),
        };

        await expect(svc.runAnalysis({ gameId: GAME.id, userId: GAME.userId, depth: 18, analysisJobId: row.id }, 0, 3)).rejects.toThrow(/^CANCELLED:/);
        expect(persistence.saveGameAnalysis).not.toHaveBeenCalled();
        expect(prisma.jobs.get(row.id).status).toBe('CANCELLED');
        expect(prisma.games.get(GAME.id).analysisStatus).toBe('PENDING');
    });

    it('in-process fallback (no REDIS_URL) deduplicates concurrent requests for a game', async () => {
        let release!: () => void;
        const grpc = { analyzeGame: jest.fn(() => new Promise((r) => { release = () => r(RESULT); })) };
        const svc = makeService({}, grpc, prisma, persistence);
        await svc.onModuleInit();
        expect(svc.isDurable).toBe(false);

        const a = await svc.enqueue({ gameId: GAME.id, userId: GAME.userId, depth: 18 });
        const b = await svc.enqueue({ gameId: GAME.id, userId: GAME.userId, depth: 18 });
        expect(a.deduplicated).toBe(false);
        expect(b).toMatchObject({ deduplicated: true, analysisJobId: a.analysisJobId });

        await new Promise((r) => setImmediate(r));
        release();
        await expect(svc.waitForResult(GAME.id, 1000)).resolves.toBe(RESULT);
        expect(grpc.analyzeGame).toHaveBeenCalledTimes(1);
    });

    describe('onWorkerFailed', () => {
        const job = (rowId: string) => ({ data: { gameId: GAME.id, userId: GAME.userId, depth: 18, analysisJobId: rowId }, attemptsMade: 1 }) as any;

        it('marks a job that BullMQ failed for stalling as FAILED, with the game', async () => {
            const svc = makeService({}, {}, prisma, persistence);
            const row = await newRow();
            prisma.jobs.get(row.id).status = 'RUNNING';

            await svc.onWorkerFailed(job(row.id), new Error('job stalled more than allowable limit'));

            expect(prisma.jobs.get(row.id)).toMatchObject({ status: 'FAILED', retryCount: 1 });
            expect(prisma.jobs.get(row.id).errorMessage).toMatch(/interrupted/);
            expect(prisma.games.get(GAME.id).analysisStatus).toBe('FAILED');
        });

        it('ignores failures the processor already recorded', async () => {
            const svc = makeService({}, {}, prisma, persistence);
            const row = await newRow();

            await svc.onWorkerFailed(job(row.id), new Error('UNAVAILABLE: engine down'));

            expect(prisma.jobs.get(row.id).status).toBe('QUEUED');
            expect(prisma.analysisJob.update).not.toHaveBeenCalled();
        });
    });
});

/**
 * Integration tests against a real Redis. Run with:
 *   REDIS_TEST_URL=redis://localhost:16379 npx jest analysis-queue
 * They are skipped (and say so) when REDIS_TEST_URL is not set.
 */
const REDIS_TEST_URL = process.env.REDIS_TEST_URL;
const describeRedis = REDIS_TEST_URL ? describe : describe.skip;
if (!REDIS_TEST_URL) {
    // eslint-disable-next-line no-console
    console.warn('Skipping BullMQ integration tests: set REDIS_TEST_URL to run them');
}

describeRedis('AnalysisQueueService with BullMQ (integration)', () => {
    jest.setTimeout(30_000);
    let svc: AnalysisQueueService;
    let prisma: ReturnType<typeof createFakePrisma>;
    let persistence: any;
    let queueName: string;

    const start = async (grpc: any) => {
        queueName = `test-analysis-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        svc = makeService(
            { REDIS_URL: REDIS_TEST_URL, ANALYSIS_QUEUE_NAME: queueName, ANALYSIS_JOB_BACKOFF_MS: '20', ANALYSIS_WORKER_CONCURRENCY: '2' },
            grpc,
            prisma,
            persistence,
        );
        await svc.onModuleInit();
    };

    beforeEach(() => {
        prisma = createFakePrisma(GAME);
        // Mirrors the real persistence service, which marks the game COMPLETED in its transaction.
        persistence = {
            saveGameAnalysis: jest.fn(async (gameId: string) => {
                prisma.games.get(gameId).analysisStatus = 'COMPLETED';
                return {};
            }),
        };
    });

    afterEach(async () => {
        await svc?.onModuleDestroy();
        const conn = new IORedis(REDIS_TEST_URL!, { maxRetriesPerRequest: null });
        const q = new Queue(queueName, { connection: conn });
        await q.obliterate({ force: true }).catch(() => undefined);
        await q.close();
        await conn.quit();
    });

    it('retries transient failures with backoff and then succeeds', async () => {
        let calls = 0;
        const grpc = {
            analyzeGame: jest.fn(async () => {
                calls++;
                if (calls < 3) throw { type: 'ServiceUnavailable', message: `transient ${calls}` };
                return RESULT;
            }),
        };
        await start(grpc);

        const { analysisJobId } = await svc.enqueue({ gameId: GAME.id, userId: GAME.userId, depth: 16 });
        await expect(svc.waitForResult(GAME.id, 20_000)).resolves.toMatchObject({ gameId: GAME.id });

        expect(grpc.analyzeGame).toHaveBeenCalledTimes(3);
        expect(prisma.jobs.get(analysisJobId)).toMatchObject({ status: 'COMPLETED', retryCount: 2, errorMessage: null });
        expect(prisma.games.get(GAME.id).analysisStatus).toBe('COMPLETED');
        expect(persistence.saveGameAnalysis).toHaveBeenCalledTimes(1);
    });

    it('gives up after the configured attempts and records the failure', async () => {
        const grpc = { analyzeGame: jest.fn(async () => { throw { type: 'InternalError', message: 'engine crashed' }; }) };
        await start(grpc);

        const { analysisJobId } = await svc.enqueue({ gameId: GAME.id, userId: GAME.userId, depth: 16 });
        await expect(svc.waitForResult(GAME.id, 20_000)).rejects.toBeDefined();

        expect(grpc.analyzeGame).toHaveBeenCalledTimes(svc.attempts);
        expect(prisma.jobs.get(analysisJobId)).toMatchObject({ status: 'FAILED', retryCount: svc.attempts, errorMessage: 'engine crashed' });
        expect(prisma.games.get(GAME.id).analysisStatus).toBe('FAILED');
    });

    it('does not retry unrecoverable input errors', async () => {
        const grpc = { analyzeGame: jest.fn(async () => { throw { type: 'BadRequest', message: 'illegal move Ke3' }; }) };
        await start(grpc);

        await svc.enqueue({ gameId: GAME.id, userId: GAME.userId, depth: 16 });
        await expect(svc.waitForResult(GAME.id, 20_000)).rejects.toMatchObject({ status: 400 });
        expect(grpc.analyzeGame).toHaveBeenCalledTimes(1);
    });

    it('deduplicates concurrent and repeated requests for the same game', async () => {
        let release!: () => void;
        const gate = new Promise<void>((r) => { release = r; });
        const grpc = { analyzeGame: jest.fn(async () => { await gate; return RESULT; }) };
        await start(grpc);

        const results = await Promise.all([
            svc.enqueue({ gameId: GAME.id, userId: GAME.userId, depth: 16 }),
            svc.enqueue({ gameId: GAME.id, userId: GAME.userId, depth: 16 }),
            svc.enqueue({ gameId: GAME.id, userId: GAME.userId, depth: 16 }),
        ]);
        const fresh = results.filter((r) => !r.deduplicated);
        expect(fresh).toHaveLength(1);
        expect(new Set(results.map((r) => r.analysisJobId)).size).toBe(1);
        // Rows created by requests that lost the race are cleaned up.
        expect([...prisma.jobs.values()]).toHaveLength(1);

        release();
        await svc.waitForResult(GAME.id, 20_000);
        expect(grpc.analyzeGame).toHaveBeenCalledTimes(1);

        // Once finished, the game can be analyzed again (not deduplicated forever).
        const again = await svc.enqueue({ gameId: GAME.id, userId: GAME.userId, depth: 16 });
        expect(again.deduplicated).toBe(false);
        await svc.waitForResult(GAME.id, 20_000);
        expect(grpc.analyzeGame).toHaveBeenCalledTimes(2);
    });

    it('admin cancel removes a waiting job before it runs', async () => {
        const grpc = { analyzeGame: jest.fn(async () => RESULT) };
        // Queue without a worker so the job stays waiting.
        queueName = `test-analysis-${Date.now()}-nw`;
        svc = makeService(
            { REDIS_URL: REDIS_TEST_URL, ANALYSIS_QUEUE_NAME: queueName, ANALYSIS_WORKER_ENABLED: 'false' },
            grpc,
            prisma,
            persistence,
        );
        await svc.onModuleInit();

        const { analysisJobId, jobId } = await svc.enqueue({ gameId: GAME.id, userId: GAME.userId, depth: 16 });
        await svc.cancel(analysisJobId);

        expect(prisma.jobs.get(analysisJobId).status).toBe('CANCELLED');
        expect(prisma.games.get(GAME.id).analysisStatus).toBe('PENDING');
        expect(await (svc as any).queue.getJob(jobId)).toBeUndefined();
    });
});
