import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';

export const COACH_FEATURE_MOVE_EXPLANATION = 'move_explanation';

export const AI_OUTCOMES = [
    'success',
    'invalid_output',
    'ungrounded',
    'refused',
    'truncated',
    'timeout',
    'rate_limited',
    'provider_error',
] as const;
export type AiOutcome = (typeof AI_OUTCOMES)[number];

/**
 * Outcomes where the provider produced a response for this user, so the
 * attempt uses up one of the user's daily generations. The other outcomes
 * (timeouts, provider rate limits and errors) are refunded. The Redis quota
 * counter and its Postgres seed use this same list, so a Redis restart
 * rebuilds the same count.
 */
export const QUOTA_COUNTED_OUTCOMES: readonly AiOutcome[] = ['success', 'invalid_output', 'ungrounded', 'refused', 'truncated'];

export interface TokenUsage {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
}

/**
 * Tokens charged against the global daily budget. Every token class counts
 * (cache reads too), which keeps the budget conservative and lets the
 * Postgres seed and the live Redis counter agree exactly.
 */
export function budgetTokens(usage: TokenUsage): number {
    return clampInt(usage.inputTokens) + clampInt(usage.outputTokens) + clampInt(usage.cacheReadTokens) + clampInt(usage.cacheWriteTokens);
}

export interface AiRequestEntry extends TokenUsage {
    /** Null for system-initiated requests. */
    userId: string | null;
    positionAnalysisId?: string | null;
    feature: string;
    kind?: string | null;
    provider: string;
    /** The model that produced the response: a fallback model when one ran. */
    model: string;
    /** The model the request asked for, when different from `model` or for clarity. */
    requestedModel?: string | null;
    fallbackUsed?: boolean;
    promptId?: string | null;
    promptVersion?: number | null;
    cacheKey?: string | null;
    outcome: AiOutcome;
    /** A short machine code (never a provider message, which may echo input). */
    errorCode?: string | null;
    attempts?: number;
    costMicroUsd?: number;
    latencyMs?: number;
}

const INT4_MAX = 2_147_483_647;

function clampInt(n: number | null | undefined, min = 0): number {
    if (typeof n !== 'number' || !Number.isFinite(n)) return min;
    return Math.min(INT4_MAX, Math.max(min, Math.round(n)));
}

function cut(s: string | null | undefined, max: number): string | null {
    if (s === null || s === undefined || s === '') return null;
    return s.length > max ? s.slice(0, max) : s;
}

/**
 * Writes one `ai_requests` row per provider call and answers the usage
 * questions that seed quotas after a Redis restart. Rows store counts and
 * codes only: no prompt, response text or provider error message.
 */
@Injectable()
export class UsageRecorder {
    private readonly logger = new Logger(UsageRecorder.name);

    constructor(private readonly prisma: PrismaService) {}

    /**
     * Never throws: losing a usage row must not fail a user's request. A
     * failure is logged and reported so the caller can decide what to do.
     */
    async record(entry: AiRequestEntry): Promise<{ status: 'recorded' } | { status: 'failed' }> {
        if (!(AI_OUTCOMES as readonly string[]).includes(entry.outcome)) {
            throw new RangeError(`unknown AI request outcome: ${entry.outcome}`);
        }
        try {
            await this.prisma.aiRequest.create({
                data: {
                    userId: entry.userId ?? null,
                    positionAnalysisId: entry.positionAnalysisId ?? null,
                    feature: cut(entry.feature, 40) ?? 'unknown',
                    kind: cut(entry.kind, 20),
                    provider: cut(entry.provider, 30) ?? 'unknown',
                    model: cut(entry.model, 80) ?? 'unknown',
                    requestedModel: cut(entry.requestedModel, 80),
                    fallbackUsed: entry.fallbackUsed === true,
                    promptId: cut(entry.promptId, 60),
                    promptVersion: entry.promptVersion ?? null,
                    cacheKey: cut(entry.cacheKey, 100),
                    outcome: entry.outcome,
                    errorCode: cut(entry.errorCode, 60),
                    attempts: clampInt(entry.attempts ?? 1, 1),
                    inputTokens: clampInt(entry.inputTokens),
                    outputTokens: clampInt(entry.outputTokens),
                    cacheReadTokens: clampInt(entry.cacheReadTokens),
                    cacheWriteTokens: clampInt(entry.cacheWriteTokens),
                    costMicroUsd: clampInt(entry.costMicroUsd),
                    latencyMs: clampInt(entry.latencyMs),
                },
            });
            return { status: 'recorded' };
        } catch (err) {
            this.logger.error(`Failed to record AI usage (${entry.feature}/${entry.outcome}): ${(err as Error)?.message ?? err}`);
            return { status: 'failed' };
        }
    }

    /** Generations that count toward a user's quota since `since`. */
    async countUserGenerationsSince(userId: string, since: Date, feature = COACH_FEATURE_MOVE_EXPLANATION): Promise<number> {
        return this.prisma.aiRequest.count({
            where: { userId, feature, createdAt: { gte: since }, outcome: { in: [...QUOTA_COUNTED_OUTCOMES] } },
        });
    }

    /** Budget tokens spent by every user and feature since `since`. */
    async sumBudgetTokensSince(since: Date): Promise<number> {
        const agg = await this.prisma.aiRequest.aggregate({
            where: { createdAt: { gte: since } },
            _sum: { inputTokens: true, outputTokens: true, cacheReadTokens: true, cacheWriteTokens: true },
        });
        const s = agg._sum;
        // Summing in JS (not SQL) so a large day can exceed int4.
        return Number(s.inputTokens ?? 0) + Number(s.outputTokens ?? 0) + Number(s.cacheReadTokens ?? 0) + Number(s.cacheWriteTokens ?? 0);
    }
}
