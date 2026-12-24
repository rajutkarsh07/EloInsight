import { Inject, Injectable, Logger, Module, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CircuitBreakers } from './circuit-breaker';
import { COACH_CONFIG, readCoachConfig } from './coach.config';
import { CoachLimits } from './coach-limits.service';
import { COACH_STORE, CoachStore } from './coach-store';
import { DedupLock } from './dedup-lock';
import { ExplanationRepository } from './explanation.repository';
import { MemoryCoachStore } from './memory-coach-store';
import { RedisCoachStore } from './redis-coach-store';
import { ResilientCoachStore } from './resilient-coach-store';
import { UsageRecorder } from './usage-recorder';

export function createCoachStore(config: Pick<ConfigService, 'get'>): CoachStore {
    const url = config.get<string>('REDIS_URL');
    if (!url) {
        new Logger('CoachStore').warn('REDIS_URL not set: coach quotas, locks and circuit state are kept in memory (single instance only)');
        return new MemoryCoachStore();
    }
    return new ResilientCoachStore(RedisCoachStore.fromUrl(url));
}

@Injectable()
class CoachStoreLifecycle implements OnModuleDestroy {
    constructor(@Inject(COACH_STORE) private readonly store: CoachStore) {}
    async onModuleDestroy() {
        await this.store.close?.();
    }
}

/**
 * Persistence and limits for the AI coach. Not imported by AppModule yet:
 * the provider and endpoints that use it arrive in later steps. Depends on
 * the global PrismaModule and ConfigModule.
 */
@Module({
    providers: [
        { provide: COACH_CONFIG, useFactory: (config: ConfigService) => readCoachConfig(config), inject: [ConfigService] },
        { provide: COACH_STORE, useFactory: createCoachStore, inject: [ConfigService] },
        CoachStoreLifecycle,
        ExplanationRepository,
        UsageRecorder,
        CoachLimits,
        DedupLock,
        CircuitBreakers,
    ],
    exports: [COACH_CONFIG, COACH_STORE, ExplanationRepository, UsageRecorder, CoachLimits, DedupLock, CircuitBreakers],
})
export class CoachInfraModule {}
