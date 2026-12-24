import {
    BadRequestException,
    HttpException,
    HttpStatus,
    Injectable,
    Logger,
    NotFoundException,
    OnModuleDestroy,
    OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Job, Queue, QueueEvents, UnrecoverableError, Worker } from 'bullmq';
import IORedis from 'ioredis';
import { PrismaService } from '../prisma/prisma.service';
import { AnalysisGrpcService, GameAnalysis } from './analysis-grpc.service';
import { AnalysisPersistenceService } from './analysis-persistence.service';
import { validatePgnForAnalysis } from './pgn-validation';

export const DEFAULT_ANALYSIS_QUEUE = 'game-analysis';

export interface AnalysisJobData {
    gameId: string;
    userId: string;
    depth: number;
    multiPv?: number;
    /** id of the AnalysisJob row mirroring this queue job */
    analysisJobId: string;
}

export interface EnqueueResult {
    /** Queue job id (deterministic per game, used for deduplication). */
    jobId: string;
    analysisJobId: string;
    /** true when an equivalent job was already queued or running. */
    deduplicated: boolean;
}

/**
 * Error-code prefixes carried in failed-job messages so a waiting HTTP
 * request can map the failure to the right status code.
 */
export const JOB_ERROR = {
    INVALID_INPUT: 'INVALID_INPUT:',
    NOT_FOUND: 'NOT_FOUND:',
    CANCELLED: 'CANCELLED:',
} as const;

const unrecoverable = (code: string, message: string) => new UnrecoverableError(`${code} ${message}`);

/** States in which a queued job is still pending or running. */
const IN_FLIGHT_STATES = new Set(['waiting', 'active', 'delayed', 'prioritized', 'waiting-children']);

/** AnalysisJob.priority is 1-10 (10 = most urgent); BullMQ uses 1 = most urgent. */
const toQueuePriority = (priority: number) => Math.max(1, Math.min(10, 11 - priority));

/**
 * Durable game-analysis queue backed by BullMQ/Redis.
 *
 * - One in-flight job per game: the job id is derived from the game id, so
 *   concurrent or repeated requests attach to the existing job (deduplication).
 * - Failed attempts are retried with exponential backoff; invalid input
 *   (missing game, bad PGN, InvalidArgument from the engine) fails immediately.
 * - Every job is mirrored in the AnalysisJob table and Game.analysisStatus so
 *   status survives restarts and is visible in the admin panel.
 * - Jobs held by a crashed process are recovered by BullMQ's stalled-job check.
 *
 * Without REDIS_URL (e.g. bare local runs) jobs execute in-process with the
 * same status tracking but without durability or retries; a warning is logged.
 */
@Injectable()
export class AnalysisQueueService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(AnalysisQueueService.name);
    private queue?: Queue<AnalysisJobData, GameAnalysis>;
    private worker?: Worker<AnalysisJobData, GameAnalysis>;
    private events?: QueueEvents;
    private connections: IORedis[] = [];
    private readonly inlineInFlight = new Map<string, Promise<GameAnalysis>>();

    readonly attempts: number;
    readonly backoffMs: number;
    private readonly queueName: string;

    constructor(
        private readonly config: ConfigService,
        private readonly prisma: PrismaService,
        private readonly grpc: AnalysisGrpcService,
        private readonly persistence: AnalysisPersistenceService,
    ) {
        this.attempts = Number(this.config.get('ANALYSIS_JOB_ATTEMPTS', 3));
        this.backoffMs = Number(this.config.get('ANALYSIS_JOB_BACKOFF_MS', 5000));
        this.queueName = this.config.get<string>('ANALYSIS_QUEUE_NAME', DEFAULT_ANALYSIS_QUEUE);
    }

    static jobIdFor(gameId: string): string {
        return `analysis-${gameId}`;
    }

    get isDurable(): boolean {
        return !!this.queue;
    }

    async onModuleInit(): Promise<void> {
        const url = this.config.get<string>('REDIS_URL');
        if (!url) {
            this.logger.warn('REDIS_URL not set: analysis jobs run in-process without durability or retries');
            return;
        }

        const connect = () => {
            const c = new IORedis(url, { maxRetriesPerRequest: null });
            this.connections.push(c);
            return c;
        };

        this.queue = new Queue(this.queueName, { connection: connect() });
        this.events = new QueueEvents(this.queueName, { connection: connect() });

        const workerEnabled = this.config.get<string>('ANALYSIS_WORKER_ENABLED', 'true') !== 'false';
        if (workerEnabled) {
            this.worker = new Worker(this.queueName, (job) => this.processJob(job), {
                connection: connect(),
                concurrency: Number(this.config.get('ANALYSIS_WORKER_CONCURRENCY', 2)),
            });
            this.worker.on('error', (err) => this.logger.error(`Worker error: ${err.message}`));
            this.worker.on('failed', (job, err) => void this.onWorkerFailed(job, err));
        }

        await Promise.all([this.queue.waitUntilReady(), this.events.waitUntilReady()]);
        this.logger.log(`Analysis queue "${this.queueName}" ready (worker ${workerEnabled ? 'enabled' : 'disabled'})`);
    }

    async onModuleDestroy(): Promise<void> {
        await this.worker?.close();
        await this.events?.close();
        await this.queue?.close();
        await Promise.all(this.connections.map((c) => c.quit().catch(() => undefined)));
    }

    // ------------------------------------------------------------------ enqueue

    async enqueue(params: {
        gameId: string;
        userId: string;
        depth?: number;
        multiPv?: number;
        priority?: number;
    }): Promise<EnqueueResult> {
        const depth = params.depth || 20;
        const priority = params.priority ?? 5;
        const jobId = AnalysisQueueService.jobIdFor(params.gameId);

        if (!this.queue) {
            return this.enqueueInline({ ...params, depth, priority }, jobId);
        }

        const existing = await this.queue.getJob(jobId);
        if (existing) {
            const state = await existing.getState();
            if (IN_FLIGHT_STATES.has(state)) {
                return { jobId, analysisJobId: existing.data.analysisJobId, deduplicated: true };
            }
            // Finished job still retained in Redis: remove it so the game can be re-analyzed.
            await existing.remove().catch(() => undefined);
        }

        const row = await this.prisma.analysisJob.create({
            data: {
                gameId: params.gameId,
                userId: params.userId,
                depth,
                priority,
                status: 'QUEUED',
                queueJobId: jobId,
            },
        });

        await this.addToQueue({ gameId: params.gameId, userId: params.userId, depth, multiPv: params.multiPv, analysisJobId: row.id }, priority);

        // Two requests can race past the getJob() check; BullMQ keeps only the
        // first job for a given id. If ours lost, drop our row and attach to the winner.
        const stored = await this.queue.getJob(jobId);
        if (stored && stored.data.analysisJobId !== row.id) {
            await this.prisma.analysisJob.delete({ where: { id: row.id } }).catch(() => undefined);
            return { jobId, analysisJobId: stored.data.analysisJobId, deduplicated: true };
        }

        await this.prisma.game.update({
            where: { id: params.gameId },
            data: { analysisStatus: 'QUEUED', analysisRequestedAt: new Date() },
        });

        return { jobId, analysisJobId: row.id, deduplicated: false };
    }

    private async addToQueue(data: AnalysisJobData, priority: number) {
        return this.queue!.add('analyze-game', data, {
            jobId: AnalysisQueueService.jobIdFor(data.gameId),
            attempts: this.attempts,
            backoff: { type: 'exponential', delay: this.backoffMs },
            priority: toQueuePriority(priority),
            removeOnComplete: { age: 600, count: 1000 },
            removeOnFail: { age: 24 * 3600, count: 5000 },
        });
    }

    private async enqueueInline(
        params: { gameId: string; userId: string; depth: number; multiPv?: number; priority: number },
        jobId: string,
    ): Promise<EnqueueResult> {
        const running = this.inlineInFlight.get(params.gameId);
        if (running) {
            const row = await this.prisma.analysisJob.findFirst({
                where: { gameId: params.gameId, status: { in: ['QUEUED', 'RUNNING'] } },
                orderBy: { createdAt: 'desc' },
            });
            return { jobId, analysisJobId: row?.id ?? '', deduplicated: true };
        }

        const row = await this.prisma.analysisJob.create({
            data: { gameId: params.gameId, userId: params.userId, depth: params.depth, priority: params.priority, status: 'QUEUED', queueJobId: jobId },
        });
        await this.prisma.game.update({
            where: { id: params.gameId },
            data: { analysisStatus: 'QUEUED', analysisRequestedAt: new Date() },
        });

        const data: AnalysisJobData = { ...params, analysisJobId: row.id };
        const promise = this.runAnalysis(data, 0, 1).finally(() => this.inlineInFlight.delete(params.gameId));
        promise.catch(() => undefined); // failures are recorded by runAnalysis
        this.inlineInFlight.set(params.gameId, promise);
        return { jobId, analysisJobId: row.id, deduplicated: false };
    }

    /**
     * Wait for the job of a game to finish and return the engine result.
     * Throws 504 if it does not finish within timeoutMs (the job keeps running).
     */
    async waitForResult(gameId: string, timeoutMs: number): Promise<GameAnalysis> {
        if (!this.queue || !this.events) {
            const inline = this.inlineInFlight.get(gameId);
            if (!inline) throw new NotFoundException('No analysis in progress for this game');
            return inline.catch((error) => {
                throw this.toHttpError(error);
            });
        }
        const job = await this.queue.getJob(AnalysisQueueService.jobIdFor(gameId));
        if (!job) throw new NotFoundException('No analysis in progress for this game');
        try {
            return await job.waitUntilFinished(this.events, timeoutMs);
        } catch (error: any) {
            if (/timed out/i.test(error?.message || '')) {
                throw new HttpException(
                    'Analysis is still running. Poll GET /analysis/game/:gameId/status for progress.',
                    HttpStatus.GATEWAY_TIMEOUT,
                );
            }
            throw this.toHttpError(error);
        }
    }

    // ------------------------------------------------------------------ worker

    /** BullMQ processor. */
    async processJob(job: Job<AnalysisJobData, GameAnalysis>): Promise<GameAnalysis> {
        const maxAttempts = job.opts.attempts ?? 1;
        return this.runAnalysis(job.data, job.attemptsMade, maxAttempts);
    }

    /**
     * Executes one attempt of an analysis job and records its outcome.
     * attemptsMade = attempts already failed before this one.
     */
    async runAnalysis(data: AnalysisJobData, attemptsMade: number, maxAttempts: number): Promise<GameAnalysis> {
        const { gameId, userId, depth, multiPv, analysisJobId } = data;

        const row = await this.prisma.analysisJob.findUnique({ where: { id: analysisJobId } });
        if (!row) {
            throw unrecoverable(JOB_ERROR.NOT_FOUND, 'Analysis job record not found');
        }
        if (row.status === 'CANCELLED') {
            throw unrecoverable(JOB_ERROR.CANCELLED, 'Analysis job was cancelled');
        }

        try {
            const game = await this.prisma.game.findFirst({ where: { id: gameId, userId } });
            if (!game) throw unrecoverable(JOB_ERROR.NOT_FOUND, 'Game not found');

            await this.prisma.analysisJob.update({
                where: { id: analysisJobId },
                data: { status: 'RUNNING', startedAt: new Date(), retryCount: attemptsMade, errorMessage: null },
            });
            await this.prisma.game.update({ where: { id: gameId }, data: { analysisStatus: 'PROCESSING' } });

            let pgn: string;
            try {
                pgn = validatePgnForAnalysis(game.pgn);
            } catch (e: any) {
                throw unrecoverable(JOB_ERROR.INVALID_INPUT, e.message);
            }

            let result: GameAnalysis;
            try {
                result = await this.grpc.analyzeGame({ gameId, pgn, depth, multiPv }, userId);
            } catch (e: any) {
                // The engine rejected the input: retrying cannot help.
                if (e?.type === 'BadRequest') throw unrecoverable(JOB_ERROR.INVALID_INPUT, e.message);
                throw new Error(e?.message || 'Analysis service error');
            }

            const latest = await this.prisma.analysisJob.findUnique({ where: { id: analysisJobId } });
            if (latest?.status === 'CANCELLED') {
                throw unrecoverable(JOB_ERROR.CANCELLED, 'Analysis job was cancelled');
            }

            await this.persistence.saveGameAnalysis(gameId, result, depth);
            await this.prisma.analysisJob.update({
                where: { id: analysisJobId },
                data: {
                    status: 'COMPLETED',
                    completedAt: new Date(),
                    totalPositions: result.moves?.length ?? 0,
                    analyzedPositions: result.moves?.length ?? 0,
                },
            });
            this.logger.log(`Analysis completed for game ${gameId}`);
            return result;
        } catch (error: any) {
            const final = error instanceof UnrecoverableError || attemptsMade + 1 >= maxAttempts;
            const cancelled = String(error?.message || '').startsWith(JOB_ERROR.CANCELLED);
            await this.recordFailure(data, error?.message || String(error), attemptsMade + 1, final, cancelled);
            throw error;
        }
    }

    /**
     * BullMQ fails a job that stalled too often (its worker died mid-run, e.g.
     * a crash or restart) without calling the processor again, so processJob's
     * own failure handling never runs and the DB row would stay RUNNING forever.
     * Other failures were already recorded by runAnalysis.
     */
    async onWorkerFailed(job: Job<AnalysisJobData> | undefined, err: Error): Promise<void> {
        if (!job?.data || !/stalled/i.test(err?.message ?? '')) return;
        await this.recordFailure(
            job.data,
            'Analysis was interrupted repeatedly (the worker restarted mid-run). Please try again.',
            job.attemptsMade,
            true,
            false,
        );
    }

    private async recordFailure(data: AnalysisJobData, message: string, attempts: number, final: boolean, cancelled: boolean) {
        this.logger.warn(`Analysis attempt ${attempts} failed for game ${data.gameId}${final ? ' (final)' : ''}: ${message}`);
        await this.prisma.analysisJob
            .update({
                where: { id: data.analysisJobId },
                data: {
                    status: cancelled ? 'CANCELLED' : final ? 'FAILED' : 'QUEUED',
                    errorMessage: cancelled ? null : message,
                    retryCount: attempts,
                    completedAt: final ? new Date() : null,
                },
            })
            .catch(() => undefined);

        if (final) {
            const hasAnalysis = await this.prisma.analysis.findUnique({ where: { gameId: data.gameId } }).catch(() => null);
            await this.prisma.game
                .update({
                    where: { id: data.gameId },
                    data: { analysisStatus: cancelled ? (hasAnalysis ? 'COMPLETED' : 'PENDING') : 'FAILED' },
                })
                .catch(() => undefined);
        } else {
            await this.prisma.game.update({ where: { id: data.gameId }, data: { analysisStatus: 'QUEUED' } }).catch(() => undefined);
        }
    }

    // ------------------------------------------------------------------ admin

    async cancel(analysisJobId: string) {
        const row = await this.prisma.analysisJob.findUnique({ where: { id: analysisJobId } });
        if (!row) throw new NotFoundException('Analysis job not found');
        if (!['QUEUED', 'RUNNING'].includes(row.status)) {
            throw new BadRequestException('Can only cancel queued or running jobs');
        }

        if (this.queue && row.queueJobId) {
            const job = await this.queue.getJob(row.queueJobId);
            if (job && job.data.analysisJobId === row.id) {
                const state = await job.getState();
                // Active jobs cannot be interrupted mid-RPC; the worker checks the
                // CANCELLED status before saving and discards the result.
                if (state !== 'active') await job.remove().catch(() => undefined);
            }
        }

        const updated = await this.prisma.analysisJob.update({
            where: { id: analysisJobId },
            data: { status: 'CANCELLED', completedAt: new Date() },
        });
        if (row.status === 'QUEUED') {
            const hasAnalysis = await this.prisma.analysis.findUnique({ where: { gameId: row.gameId } });
            await this.prisma.game.update({
                where: { id: row.gameId },
                data: { analysisStatus: hasAnalysis ? 'COMPLETED' : 'PENDING' },
            });
        }
        return updated;
    }

    async retry(analysisJobId: string) {
        const row = await this.prisma.analysisJob.findUnique({ where: { id: analysisJobId } });
        if (!row) throw new NotFoundException('Analysis job not found');
        if (row.status !== 'FAILED') throw new BadRequestException('Can only retry failed jobs');

        const updated = await this.prisma.analysisJob.update({
            where: { id: analysisJobId },
            data: { status: 'QUEUED', errorMessage: null, analyzedPositions: 0, currentMove: null, completedAt: null },
        });
        await this.prisma.game.update({ where: { id: row.gameId }, data: { analysisStatus: 'QUEUED' } });

        const data: AnalysisJobData = { gameId: row.gameId, userId: row.userId, depth: row.depth, analysisJobId: row.id };
        if (this.queue) {
            const jobId = AnalysisQueueService.jobIdFor(row.gameId);
            const existing = await this.queue.getJob(jobId);
            if (existing && IN_FLIGHT_STATES.has(await existing.getState())) {
                throw new BadRequestException('Another analysis for this game is already in progress');
            }
            await existing?.remove().catch(() => undefined);
            await this.addToQueue(data, row.priority);
        } else {
            this.runAnalysis(data, 0, 1).catch(() => undefined);
        }
        return updated;
    }

    async updatePriority(analysisJobId: string, priority: number) {
        const row = await this.prisma.analysisJob.findUnique({ where: { id: analysisJobId } });
        if (!row) throw new NotFoundException('Analysis job not found');
        if (priority < 1 || priority > 10) throw new BadRequestException('Priority must be between 1 and 10');

        if (this.queue && row.queueJobId) {
            const job = await this.queue.getJob(row.queueJobId);
            if (job && job.data.analysisJobId === row.id && (await job.getState()) !== 'active') {
                await job.changePriority({ priority: toQueuePriority(priority) }).catch(() => undefined);
            }
        }
        return this.prisma.analysisJob.update({ where: { id: analysisJobId }, data: { priority } });
    }

    async getQueueCounts() {
        if (!this.queue) return { durable: false };
        const counts = await this.queue.getJobCounts('waiting', 'active', 'delayed', 'prioritized', 'completed', 'failed');
        return { durable: true, ...counts };
    }

    private toHttpError(error: any): HttpException {
        const message: string = error?.message || 'Analysis failed';
        const strip = (code: string) => message.slice(code.length).trim();
        if (message.startsWith(JOB_ERROR.NOT_FOUND)) return new NotFoundException(strip(JOB_ERROR.NOT_FOUND));
        if (message.startsWith(JOB_ERROR.INVALID_INPUT)) return new BadRequestException(strip(JOB_ERROR.INVALID_INPUT));
        if (message.startsWith(JOB_ERROR.CANCELLED)) {
            return new HttpException(strip(JOB_ERROR.CANCELLED), HttpStatus.CONFLICT);
        }
        return new HttpException({ statusCode: 500, message, error: 'AnalysisFailed' }, HttpStatus.INTERNAL_SERVER_ERROR);
    }
}
