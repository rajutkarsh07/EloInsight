import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { EXPLANATION_KINDS, ExplanationKind, MoveExplanation, parseMoveExplanation } from '../domain/explanation.schema';

export interface NewExplanation {
    positionAnalysisId: string;
    /** From `explanationCacheKey`; unique across the table. */
    cacheKey: string;
    kind: ExplanationKind;
    promptId: string;
    promptVersion: number;
    schemaVersion: number;
    provider: string;
    model: string;
    factsHash: string;
    content: MoveExplanation;
    inputTokens: number;
    outputTokens: number;
}

export interface StoredExplanation extends NewExplanation {
    id: string;
    createdAt: Date;
}

export type SaveResult =
    | { status: 'created'; explanation: StoredExplanation }
    /** Another request stored the same cache key first; its row is returned. */
    | { status: 'existing'; explanation: StoredExplanation }
    /** The position was deleted (game deleted or re-analysed) before the save. */
    | { status: 'position_missing' };

type Row = Prisma.MoveExplanationGetPayload<Record<string, never>>;

const MAX_POSITIONS_PER_LOOKUP = 500;

function prismaCode(err: unknown): string | undefined {
    return typeof err === 'object' && err !== null && 'code' in err ? String((err as { code: unknown }).code) : undefined;
}

/**
 * Durable cache of validated, grounded explanations.
 *
 * Rows cascade-delete with their `position_analysis` row, so deleting a game
 * (or re-analysing it, which recreates its positions) removes its
 * explanations. Concurrent saves of the same cache key are resolved by the
 * unique index: the loser gets the winner's row back instead of an error.
 */
@Injectable()
export class ExplanationRepository {
    private readonly logger = new Logger(ExplanationRepository.name);

    constructor(private readonly prisma: PrismaService) {}

    async findByCacheKey(cacheKey: string): Promise<StoredExplanation | null> {
        if (!cacheKey) return null;
        const row = await this.prisma.moveExplanation.findUnique({ where: { cacheKey } });
        return row ? this.toStored(row) : null;
    }

    /** Stored explanations for a set of positions (e.g. one game's moments). */
    async findForPositions(positionAnalysisIds: string[], kind?: ExplanationKind): Promise<StoredExplanation[]> {
        const ids = [...new Set(positionAnalysisIds.filter(Boolean))];
        if (ids.length === 0) return [];
        if (ids.length > MAX_POSITIONS_PER_LOOKUP) {
            throw new RangeError(`at most ${MAX_POSITIONS_PER_LOOKUP} positions per lookup, got ${ids.length}`);
        }
        const rows = await this.prisma.moveExplanation.findMany({
            where: { positionAnalysisId: { in: ids }, ...(kind ? { kind } : {}) },
            orderBy: { createdAt: 'asc' },
        });
        return rows.map((r) => this.toStored(r)).filter((r): r is StoredExplanation => r !== null);
    }

    async save(input: NewExplanation): Promise<SaveResult> {
        const parsed = parseMoveExplanation(input.content);
        if (parsed.status !== 'valid') {
            // Callers validate and ground output before saving; reaching this
            // is a programming error, not a model failure.
            throw new TypeError('refusing to store an explanation that does not match the schema');
        }
        try {
            const row = await this.prisma.moveExplanation.create({
                data: {
                    positionAnalysisId: input.positionAnalysisId,
                    cacheKey: input.cacheKey,
                    kind: input.kind,
                    promptId: input.promptId,
                    promptVersion: input.promptVersion,
                    schemaVersion: input.schemaVersion,
                    provider: input.provider,
                    model: input.model,
                    factsHash: input.factsHash,
                    content: parsed.value as Prisma.InputJsonValue,
                    inputTokens: input.inputTokens,
                    outputTokens: input.outputTokens,
                },
            });
            return { status: 'created', explanation: this.toStored(row)! };
        } catch (err) {
            const code = prismaCode(err);
            if (code === 'P2003') return { status: 'position_missing' };
            if (code !== 'P2002') throw err;
            const existing = await this.findByCacheKey(input.cacheKey);
            // The winner's row can vanish between the conflict and the read if
            // its position was deleted in that instant.
            return existing ? { status: 'existing', explanation: existing } : { status: 'position_missing' };
        }
    }

    /** Rows whose content no longer matches the schema are treated as cache misses. */
    private toStored(row: Row): StoredExplanation | null {
        const parsed = parseMoveExplanation(row.content);
        if (parsed.status !== 'valid' || !(EXPLANATION_KINDS as readonly string[]).includes(row.kind)) {
            this.logger.warn(`Ignoring stored explanation ${row.id}: content or kind does not match the current schema`);
            return null;
        }
        return {
            id: row.id,
            positionAnalysisId: row.positionAnalysisId,
            cacheKey: row.cacheKey,
            kind: row.kind as ExplanationKind,
            promptId: row.promptId,
            promptVersion: row.promptVersion,
            schemaVersion: row.schemaVersion,
            provider: row.provider,
            model: row.model,
            factsHash: row.factsHash,
            content: parsed.value,
            inputTokens: row.inputTokens,
            outputTokens: row.outputTokens,
            createdAt: row.createdAt,
        };
    }
}
