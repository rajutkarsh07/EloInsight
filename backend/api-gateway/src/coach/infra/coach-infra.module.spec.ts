import { Logger } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { PrismaModule } from '../../prisma/prisma.module';
import { PrismaService } from '../../prisma/prisma.service';
import { CircuitBreakers } from './circuit-breaker';
import { COACH_CONFIG, COACH_CONFIG_DEFAULTS, CoachConfig, nextUtcMidnight, readCoachConfig, utcDay, utcDayStart } from './coach.config';
import { CoachInfraModule, createCoachStore } from './coach-infra.module';
import { CoachLimits } from './coach-limits.service';
import { COACH_STORE } from './coach-store';
import { DedupLock } from './dedup-lock';
import { ExplanationRepository } from './explanation.repository';
import { MemoryCoachStore } from './memory-coach-store';
import { ResilientCoachStore } from './resilient-coach-store';
import { UsageRecorder } from './usage-recorder';

const cfg = (values: Record<string, string | undefined>) => ({ get: (k: string) => values[k] }) as any;

describe('readCoachConfig', () => {
    it('uses defaults when nothing is set', () => {
        expect(readCoachConfig()).toEqual(COACH_CONFIG_DEFAULTS);
        expect(readCoachConfig(cfg({}))).toEqual(COACH_CONFIG_DEFAULTS);
    });

    it('reads positive integers and ignores invalid values', () => {
        const c = readCoachConfig(
            cfg({ COACH_USER_DAILY_LIMIT: '5', COACH_GLOBAL_DAILY_TOKEN_BUDGET: '-1', COACH_CIRCUIT_COOLDOWN_MS: 'abc', COACH_LOCK_TTL_MS: '1.5' }),
        );
        expect(c.userDailyLimit).toBe(5);
        expect(c.globalDailyTokenBudget).toBe(COACH_CONFIG_DEFAULTS.globalDailyTokenBudget);
        expect(c.circuitCooldownMs).toBe(COACH_CONFIG_DEFAULTS.circuitCooldownMs);
        expect(c.lockTtlMs).toBe(COACH_CONFIG_DEFAULTS.lockTtlMs);
    });

    it('keeps the lock wait shorter than the lock TTL', () => {
        const c = readCoachConfig(cfg({ COACH_LOCK_TTL_MS: '1000', COACH_LOCK_WAIT_MS: '5000', COACH_LOCK_POLL_MS: '2000' }));
        expect(c.lockWaitMs).toBe(999);
        expect(c.lockPollMs).toBe(999);
    });

    it('computes UTC day windows', () => {
        const late = new Date('2026-12-31T23:59:59.999Z');
        expect(utcDay(late)).toBe('20261231');
        expect(utcDayStart(late).toISOString()).toBe('2026-12-31T00:00:00.000Z');
        expect(nextUtcMidnight(late).toISOString()).toBe('2027-01-01T00:00:00.000Z');
    });
});

describe('createCoachStore', () => {
    it('uses memory without REDIS_URL and a Redis-first resilient store with it', async () => {
        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        try {
            expect(createCoachStore(cfg({}))).toBeInstanceOf(MemoryCoachStore);
            const resilient = createCoachStore(cfg({ REDIS_URL: 'redis://127.0.0.1:1' }));
            expect(resilient).toBeInstanceOf(ResilientCoachStore);
            await resilient.close?.();
        } finally {
            warn.mockRestore();
        }
    });
});

describe('CoachInfraModule', () => {
    it('wires every coach infrastructure provider', async () => {
        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        const prev = process.env.REDIS_URL;
        delete process.env.REDIS_URL;
        try {
            const moduleRef = await Test.createTestingModule({
                imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [() => ({ COACH_USER_DAILY_LIMIT: '7' })] }), PrismaModule, CoachInfraModule],
            })
                .overrideProvider(PrismaService)
                .useValue({ aiRequest: {}, moveExplanation: {} })
                .compile();
            expect(moduleRef.get<CoachConfig>(COACH_CONFIG).userDailyLimit).toBe(7);
            expect(moduleRef.get(COACH_STORE)).toBeInstanceOf(MemoryCoachStore);
            for (const token of [ExplanationRepository, UsageRecorder, CoachLimits, DedupLock, CircuitBreakers]) {
                expect(moduleRef.get(token)).toBeInstanceOf(token);
            }
            await moduleRef.close();
        } finally {
            if (prev !== undefined) process.env.REDIS_URL = prev;
            warn.mockRestore();
        }
    });
});
