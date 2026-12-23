import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AnalysisController } from './analysis.controller';
import { AnalysisGrpcService } from './analysis-grpc.service';
import { PrismaModule } from '../prisma/prisma.module';
import { AnalysisPersistenceService } from './analysis-persistence.service';
import { AnalysisQueueService } from './analysis-queue.service';

@Module({
    imports: [ConfigModule, PrismaModule],
    controllers: [AnalysisController],
    providers: [AnalysisGrpcService, AnalysisPersistenceService, AnalysisQueueService],
    exports: [AnalysisGrpcService, AnalysisQueueService],
})
export class AnalysisModule { }
