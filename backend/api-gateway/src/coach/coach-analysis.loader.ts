import { Injectable } from '@nestjs/common';
import { loadOwnedAnalysis } from '../analysis/analysis-view';
import { buildCoachingContext, CoachingContext } from '../analysis/coaching/coaching-context';
import { PrismaService } from '../prisma/prisma.service';
import { CoachError } from './coach.errors';

export interface CoachAnalysis {
    /** Both players' moments: the owner may study either side. */
    context: CoachingContext;
    /** position_analysis row for a 1-based move index, or null. */
    positionIdFor(moveIndex: number): string | null;
}

/** Loads the Stockfish analysis of a game the user owns; the only source of chess facts for the coach. */
@Injectable()
export class CoachAnalysisLoader {
    constructor(private readonly prisma: PrismaService) {}

    async load(gameId: string, userId: string): Promise<CoachAnalysis> {
        const owned = await loadOwnedAnalysis(this.prisma, gameId, userId);
        if (owned.status === 'not_found') throw new CoachError('game_not_found');
        if (owned.status === 'not_analysed' || owned.view.moves.length === 0) throw new CoachError('not_analysed');
        const { positionIds } = owned;
        return {
            context: buildCoachingContext(owned.view, null),
            positionIdFor: (moveIndex) => positionIds[moveIndex - 1] ?? null,
        };
    }
}
