import { Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'crypto';
import { FakeLlmProvider, G4_EXPLANATION, reply } from './__fixtures__/coach-fakes';
import { CoachAnalysisLoader } from './coach-analysis.loader';
import { CoachError } from './coach.errors';
import { CoachService } from './coach.service';
import { E5, F3, G4, MATE, START } from './domain/__fixtures__/contexts';
import { CircuitBreakers } from './infra/circuit-breaker';
import { COACH_CONFIG_DEFAULTS } from './infra/coach.config';
import { CoachLimits } from './infra/coach-limits.service';
import { DedupLock } from './infra/dedup-lock';
import { ExplanationRepository } from './infra/explanation.repository';
import { MemoryCoachStore } from './infra/memory-coach-store';
import { UsageRecorder } from './infra/usage-recorder';

/**
 * The whole request lifecycle against real Postgres rows (fool's mate,
 * analysed): ownership, the real analysis loader and MoveFacts, explanation
 * caching and usage rows. Only the provider is fake, so no API call is made.
 * Counters use an in-memory store so the shared dev Redis budget is untouched;
 * the Redis store itself is covered by the Redis contract tests.
 *
 *   DATABASE_TEST_URL=postgresql://…@localhost:15432/eloinsight
 */
const DATABASE_TEST_URL = process.env.DATABASE_TEST_URL;

const SECRET_WHITE = 'alice_the_great';
const SECRET_BLACK = 'bob_secret_handle';
const PGN = `[Event "Secret Club Championship"]\n[White "${SECRET_WHITE}"]\n[Black "${SECRET_BLACK}"]\n\n1. f3 e5 2. g4 {my private note} Qh4# 0-1`;

(DATABASE_TEST_URL ? describe : describe.skip)('CoachService on Postgres (integration)', () => {
    const run = randomUUID().slice(0, 8);
    let prisma: PrismaClient;
    let provider: FakeLlmProvider;
    let service: CoachService;
    let usage: UsageRecorder;
    let userId: string;
    let otherUserId: string;
    let gameId: string;
    let positionIds: string[];

    beforeAll(async () => {
        jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
        jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        prisma = new PrismaClient({ datasources: { db: { url: DATABASE_TEST_URL } } });

        userId = (await prisma.user.create({ data: { email: `coach-svc-${run}@example.invalid`, username: `coach_svc_${run}` } })).id;
        otherUserId = (await prisma.user.create({ data: { email: `coach-oth-${run}@example.invalid`, username: `coach_oth_${run}` } })).id;
        const game = await prisma.game.create({
            data: {
                userId,
                platform: 'MANUAL',
                externalId: `coach-svc-${run}`,
                pgn: PGN,
                whitePlayer: SECRET_WHITE,
                blackPlayer: SECRET_BLACK,
                result: 'BLACK_WIN',
                openingName: 'Barnes Opening: Fool Mate Variation',
                playedAt: new Date(),
            },
        });
        gameId = game.id;
        const analysis = await prisma.analysis.create({ data: { gameId, analysisDepth: 18, engineVersion: 'Stockfish 17' } });
        const rows = [
            { moveNumber: 1, halfMove: 1, fenBefore: START, fen: F3, evaluationBefore: 30, evaluation: 40, playedMove: 'f3', playedMoveUci: 'f2f3', bestMove: 'e4', bestMoveUci: 'e2e4', classification: 'INACCURACY' as const, centipawnLoss: 70, pv: ['e7e5'] },
            { moveNumber: 1, halfMove: 2, fenBefore: F3, fen: E5, evaluationBefore: 40, evaluation: -40, playedMove: 'e5', playedMoveUci: 'e7e5', bestMove: 'e5', bestMoveUci: 'e7e5', classification: 'BEST' as const, centipawnLoss: 0, pv: ['g2g4'] },
            {
                moveNumber: 2, halfMove: 3, fenBefore: E5, fen: G4, evaluationBefore: -40, evaluation: null, mateIn: 1,
                playedMove: 'g4', playedMoveUci: 'g2g4', bestMove: 'e4', bestMoveUci: 'e2e4', classification: 'BLUNDER' as const, centipawnLoss: 1000, isBlunder: true,
                pv: ['d8h4'],
                candidateLines: [{ rank: 1, moveUci: 'e2e4', moveSan: 'e4', evaluation: { centipawns: -40, isMate: false }, pv: ['e2e4', 'b8c6'] }],
            },
            { moveNumber: 2, halfMove: 4, fenBefore: G4, fen: MATE, evaluationBefore: null, mateInBefore: 1, evaluation: null, mateIn: 0, playedMove: 'Qh4#', playedMoveUci: 'd8h4', bestMove: 'Qh4#', bestMoveUci: 'd8h4', classification: 'BEST' as const, centipawnLoss: 0, isBest: true, pv: [] },
        ];
        positionIds = [];
        for (const row of rows) positionIds.push((await prisma.positionAnalysis.create({ data: { analysisId: analysis.id, depth: 18, ...row } })).id);

        const store = new MemoryCoachStore();
        const config = { ...COACH_CONFIG_DEFAULTS, userDailyLimit: 3, lockPollMs: 5 };
        const repo = new ExplanationRepository(prisma as any);
        usage = new UsageRecorder(prisma as any);
        provider = new FakeLlmProvider();
        service = new CoachService(
            provider,
            new CoachAnalysisLoader(prisma as any),
            repo,
            usage,
            new CoachLimits(store, usage, config),
            new DedupLock(store, config),
            new CircuitBreakers(store, config),
            config,
        );
    });

    afterAll(async () => {
        // Explanations cascade with the game; ai_requests rows go with the users.
        await prisma.aiRequest.deleteMany({ where: { userId: { in: [userId, otherUserId] } } });
        await prisma.user.deleteMany({ where: { id: { in: [userId, otherUserId] } } });
        await prisma.$disconnect();
        jest.restoreAllMocks();
    });

    it('lists the blunder as an explainable moment built from the stored analysis', async () => {
        const list = await service.listForGame(userId, gameId);
        const g4 = list.moments.find((m) => m.moveIndex === 3);
        expect(g4).toMatchObject({ playedSan: 'g4', classification: 'blunder', side: 'white', explainable: true, explanations: [] });
    });

    it('generates from Stockfish facts only, stores it, records usage, then serves the cache', async () => {
        provider.script(reply(G4_EXPLANATION, { servedModel: 'fallback-model', fallbackUsed: true, costMicroUsd: null }));
        const first = await service.explain({ userId, gameId, moveIndex: 3, kind: 'standard' });
        expect(first).toMatchObject({ status: 'generated', quota: { used: 1, limit: 3 } });

        const [req] = provider.requests;
        const sent = `${req.system}\n${req.user}`;
        for (const secret of [SECRET_WHITE, SECRET_BLACK, 'Secret Club', 'private note', 'Barnes', gameId, userId, ...positionIds]) {
            expect(sent).not.toContain(secret);
        }
        expect(sent).toContain(E5); // the position comes from the stored analysis

        const stored = await prisma.moveExplanation.findMany({ where: { positionAnalysisId: positionIds[2] } });
        expect(stored).toHaveLength(1);
        expect(stored[0]).toMatchObject({ kind: 'standard', provider: 'fake', model: 'fallback-model', content: G4_EXPLANATION });

        const rows = await prisma.aiRequest.findMany({ where: { userId } });
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
            positionAnalysisId: positionIds[2],
            outcome: 'success',
            attempts: 1,
            model: 'fallback-model',
            requestedModel: 'fake-model',
            fallbackUsed: true,
        });

        const again = await service.explain({ userId, gameId, moveIndex: 3, kind: 'standard' });
        expect(again.status).toBe('cached');
        expect(provider.requests).toHaveLength(1);
        await expect(prisma.aiRequest.count({ where: { userId } })).resolves.toBe(1);
        await expect(service.status(userId)).resolves.toMatchObject({ quota: { used: 1 } });

        const list = await service.listForGame(userId, gameId);
        expect(list.moments.find((m) => m.moveIndex === 3)!.explanations).toHaveLength(1);
    });

    it('hides the game from other users and rejects non-moments', async () => {
        await expect(service.explain({ userId: otherUserId, gameId, moveIndex: 3, kind: 'standard' })).rejects.toMatchObject({ code: 'game_not_found' });
        await expect(service.listForGame(otherUserId, gameId)).rejects.toBeInstanceOf(CoachError);
        await expect(service.explain({ userId, gameId, moveIndex: 2, kind: 'standard' })).rejects.toMatchObject({ code: 'move_not_explainable' });
        await expect(service.explain({ userId, gameId, moveIndex: 99, kind: 'standard' })).rejects.toMatchObject({ code: 'move_not_explainable' });
        expect(provider.requests).toHaveLength(1);
    });

    it('reports not_analysed for a game without analysis', async () => {
        const bare = await prisma.game.create({
            data: { userId, platform: 'MANUAL', externalId: `coach-svc-bare-${run}`, pgn: '1. e4 *', whitePlayer: 'w', blackPlayer: 'b', result: 'ONGOING', playedAt: new Date() },
        });
        await expect(service.explain({ userId, gameId: bare.id, moveIndex: 1, kind: 'standard' })).rejects.toMatchObject({ code: 'not_analysed' });
    });

    it('re-analysis removes stored explanations with their positions', async () => {
        await prisma.analysis.delete({ where: { gameId } });
        await expect(prisma.moveExplanation.count({ where: { positionAnalysisId: { in: positionIds } } })).resolves.toBe(0);
        // Usage history survives for quotas and budgets.
        await expect(prisma.aiRequest.count({ where: { userId } })).resolves.toBe(1);
    });
});
