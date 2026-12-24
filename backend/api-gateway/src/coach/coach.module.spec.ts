import { Logger } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { DisabledLlmProvider } from '../llm/disabled.provider';
import { LLM_PROVIDER } from '../llm/llm.types';
import { PrismaModule } from '../prisma/prisma.module';
import { PrismaService } from '../prisma/prisma.service';
import { CoachController } from './coach.controller';
import { CoachModule } from './coach.module';
import { CoachService } from './coach.service';
import { CoachTimingError } from './coach-timing';

async function compile(env: Record<string, string>) {
    const prevRedis = process.env.REDIS_URL;
    delete process.env.REDIS_URL;
    try {
        return await Test.createTestingModule({
            imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, ignoreEnvVars: true, load: [() => env] }), PrismaModule, CoachModule],
        })
            .overrideProvider(PrismaService)
            .useValue({ aiRequest: {}, moveExplanation: {}, game: {} })
            .compile();
    } finally {
        if (prevRedis !== undefined) process.env.REDIS_URL = prevRedis;
    }
}

describe('CoachModule', () => {
    beforeAll(() => {
        for (const level of ['log', 'warn'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    });
    afterAll(() => jest.restoreAllMocks());

    it('wires the controller and service with the disabled provider by default', async () => {
        const moduleRef = await compile({});
        expect(moduleRef.get(CoachController)).toBeInstanceOf(CoachController);
        const service = moduleRef.get(CoachService);
        expect(moduleRef.get(LLM_PROVIDER)).toBeInstanceOf(DisabledLlmProvider);
        expect(service.enabled).toBe(false);
        await expect(service.explain({ userId: 'u', gameId: 'g', moveIndex: 3, kind: 'standard' })).rejects.toMatchObject({ code: 'coach_unavailable' });
        await moduleRef.close();
    });

    it('keeps the configured LLM timeout inside the lock TTL', async () => {
        const moduleRef = await compile({ COACH_LLM_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'test-key-not-real', COACH_LLM_MODEL: 'some-model', COACH_LLM_TIMEOUT_MS: '60000' });
        const { timing } = moduleRef.get(CoachService);
        expect(timing.attemptTimeoutMs).toBe(20_000);
        expect(timing.maxAttempts * timing.attemptTimeoutMs + timing.overheadMs).toBeLessThanOrEqual(45_000);
        await moduleRef.close();
    });

    it('refuses to start when the lock TTL cannot cover a generation', async () => {
        await expect(compile({ COACH_LOCK_TTL_MS: '6000' })).rejects.toBeInstanceOf(CoachTimingError);
    });
});
