import { Module } from '@nestjs/common';
import { LlmModule } from '../llm/llm.module';
import { CoachAnalysisLoader } from './coach-analysis.loader';
import { CoachController } from './coach.controller';
import { CoachService } from './coach.service';
import { CoachInfraModule } from './infra/coach-infra.module';

/** AI move explanations: /coach endpoints. Depends on the global Prisma and Config modules. */
@Module({
    imports: [CoachInfraModule, LlmModule],
    controllers: [CoachController],
    providers: [CoachAnalysisLoader, CoachService],
})
export class CoachModule {}
