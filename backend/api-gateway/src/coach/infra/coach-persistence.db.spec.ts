import { Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'crypto';
import { CoachLimits } from './coach-limits.service';
import { COACH_CONFIG_DEFAULTS, utcDayStart } from './coach.config';
import { ExplanationRepository, NewExplanation } from './explanation.repository';
import { MemoryCoachStore } from './memory-coach-store';
import { UsageRecorder } from './usage-recorder';

/**
 * Runs against a real Postgres with the ai_coach migration applied, e.g.
 * DATABASE_TEST_URL=postgresql://eloinsight:…@localhost:15432/eloinsight.
 * Every row it creates belongs to a throwaway user and is removed afterwards.
 */
const DATABASE_TEST_URL = process.env.DATABASE_TEST_URL;

const CONTENT = {
    summary: 'g4 opens the king and allows mate.',
    whatWasMissed: 'Qh4 is checkmate after g4.',
    whyBestIsBetter: 'Nc3 develops and keeps the diagonal closed.',
    concept: 'king_safety' as const,
    lesson: 'Check open diagonals before pushing king-side pawns.',
    referencedMoves: ['g4', 'Qh4#', 'Nc3'],
};

(DATABASE_TEST_URL ? describe : describe.skip)('Coach persistence on Postgres (integration)', () => {
    const run = randomUUID().slice(0, 8);
    let prisma: PrismaClient;
    let repo: ExplanationRepository;
    let usage: UsageRecorder;
    let userId: string;
    let gameId: string;
    let positionIds: string[];
    const requestIds: string[] = [];

    const explanation = (positionAnalysisId: string, suffix: string): NewExplanation => ({
        positionAnalysisId,
        cacheKey: `coach:expl:v1:test-${run}-${suffix}`,
        kind: 'standard',
        promptId: 'move-explanation',
        promptVersion: 1,
        schemaVersion: 1,
        provider: 'anthropic',
        model: 'claude-opus-5-5',
        factsHash: 'f'.repeat(64),
        content: CONTENT,
        inputTokens: 10,
        outputTokens: 5,
    });

    beforeAll(async () => {
        jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
        prisma = new PrismaClient({ datasources: { db: { url: DATABASE_TEST_URL } } });
        repo = new ExplanationRepository(prisma as any);
        usage = new UsageRecorder(prisma as any);
        const user = await prisma.user.create({ data: { email: `coach-test-${run}@example.invalid`, username: `coach_test_${run}` } });
        userId = user.id;
        const game = await prisma.game.create({
            data: {
                userId,
                platform: 'MANUAL',
                externalId: `coach-test-${run}`,
                pgn: '1. f3 e5 2. g4 Qh4# 0-1',
                whitePlayer: 'w',
                blackPlayer: 'b',
                result: 'BLACK_WIN',
                playedAt: new Date(),
            },
        });
        gameId = game.id;
        const analysis = await prisma.analysis.create({ data: { gameId, analysisDepth: 18 } });
        positionIds = [];
        for (const halfMove of [3, 4]) {
            const p = await prisma.positionAnalysis.create({
                data: { analysisId: analysis.id, moveNumber: 2, halfMove, fen: 'x', bestMove: 'b1c3', playedMove: 'g2g4', classification: 'BLUNDER' },
            });
            positionIds.push(p.id);
        }
    });

    afterAll(async () => {
        await prisma.aiRequest.deleteMany({ where: { id: { in: requestIds } } });
        await prisma.user.deleteMany({ where: { id: userId } });
        await prisma.$disconnect();
        jest.restoreAllMocks();
    });

    it('stores an explanation and serves it as a cache hit', async () => {
        const input = explanation(positionIds[0], 'hit');
        await expect(repo.findByCacheKey(input.cacheKey)).resolves.toBeNull();
        const saved = await repo.save(input);
        expect(saved.status).toBe('created');
        const hit = await repo.findByCacheKey(input.cacheKey);
        expect(hit).toMatchObject({ positionAnalysisId: positionIds[0], kind: 'standard', content: CONTENT });
        await expect(repo.findForPositions(positionIds)).resolves.toHaveLength(1);
    });

    it('concurrent saves of one cache key store exactly one row and all callers get it', async () => {
        const input = explanation(positionIds[1], 'race');
        const results = await Promise.all(Array.from({ length: 8 }, () => repo.save(input)));
        expect(results.filter((r) => r.status === 'created')).toHaveLength(1);
        expect(results.filter((r) => r.status === 'existing')).toHaveLength(7);
        const ids = new Set(results.map((r) => (r.status === 'position_missing' ? null : r.explanation.id)));
        expect(ids.size).toBe(1);
        await expect(prisma.moveExplanation.count({ where: { cacheKey: input.cacheKey } })).resolves.toBe(1);
    });

    it('records usage and seeds the quota and budget from it', async () => {
        const tokensBefore = await usage.sumBudgetTokensSince(utcDayStart(new Date()));
        for (const outcome of ['success', 'ungrounded', 'timeout'] as const) {
            await expect(
                usage.record({
                    userId,
                    positionAnalysisId: positionIds[0],
                    feature: 'move_explanation',
                    provider: 'anthropic',
                    model: 'claude-opus-5-5',
                    outcome,
                    inputTokens: 100,
                    outputTokens: 20,
                }),
            ).resolves.toEqual({ status: 'recorded' });
        }
        const rows = await prisma.aiRequest.findMany({ where: { userId }, select: { id: true } });
        requestIds.push(...rows.map((r) => r.id));
        expect(rows).toHaveLength(3);

        // timeout is refunded, so only 2 of the 3 count toward the quota.
        await expect(usage.countUserGenerationsSince(userId, utcDayStart(new Date()))).resolves.toBe(2);
        await expect(usage.sumBudgetTokensSince(utcDayStart(new Date()))).resolves.toBe(tokensBefore + 360);

        const limits = new CoachLimits(new MemoryCoachStore(), usage, { ...COACH_CONFIG_DEFAULTS, userDailyLimit: 3 });
        await expect(limits.reserveUserGeneration(userId)).resolves.toMatchObject({ status: 'reserved', used: 3 });
        await expect(limits.reserveUserGeneration(userId)).resolves.toMatchObject({ status: 'exceeded' });
    });

    it('a usage row for a deleted user is refused by the foreign key but does not throw', async () => {
        await expect(
            usage.record({ userId: randomUUID(), feature: 'move_explanation', provider: 'anthropic', model: 'm', outcome: 'success' }),
        ).resolves.toEqual({ status: 'failed' });
    });

    it('deleting the game deletes its explanations and unlinks (keeps) usage rows', async () => {
        await prisma.game.delete({ where: { id: gameId } });
        await expect(prisma.moveExplanation.count({ where: { positionAnalysisId: { in: positionIds } } })).resolves.toBe(0);
        await expect(repo.findByCacheKey(explanation(positionIds[0], 'hit').cacheKey)).resolves.toBeNull();
        const rows = await prisma.aiRequest.findMany({ where: { id: { in: requestIds } } });
        expect(rows).toHaveLength(3);
        expect(rows.every((r) => r.positionAnalysisId === null && r.userId === userId)).toBe(true);
    });

    it('saving for a position that no longer exists reports position_missing', async () => {
        await expect(repo.save(explanation(positionIds[0], 'gone'))).resolves.toEqual({ status: 'position_missing' });
    });

    it('deleting the user keeps usage rows for accounting but drops the link', async () => {
        await prisma.user.delete({ where: { id: userId } });
        const rows = await prisma.aiRequest.findMany({ where: { id: { in: requestIds } } });
        expect(rows).toHaveLength(3);
        expect(rows.every((r) => r.userId === null)).toBe(true);
    });
});
