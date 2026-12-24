import { Inject, Injectable, Logger } from '@nestjs/common';
import { LlmError } from '../llm/llm-error';
import { LLM_PROVIDER, LlmProvider, LlmUsage, ZERO_USAGE } from '../llm/llm.types';
import { CoachAnalysis, CoachAnalysisLoader } from './coach-analysis.loader';
import { CoachError, secondsUntil } from './coach.errors';
import { CoachTiming, computeCoachTiming } from './coach-timing';
import { explanationCacheKey } from './domain/cache-key';
import {
    EXPLANATION_KINDS,
    EXPLANATION_SCHEMA_VERSION,
    ExplanationKind,
    MOVE_EXPLANATION_SCHEMA_NAME,
    moveExplanationJsonSchema,
    MoveExplanation,
    parseMoveExplanation,
} from './domain/explanation.schema';
import { checkGrounding, Violation } from './domain/grounding.guard';
import { MoveFactsError, MoveFactsResult, projectMoveFacts } from './domain/move-facts';
import { CircuitBreakers, CircuitDecision } from './infra/circuit-breaker';
import { COACH_CONFIG, CoachConfig } from './infra/coach.config';
import { CoachLimits, TokenReservation, UserQuotaReservation } from './infra/coach-limits.service';
import { DedupLock } from './infra/dedup-lock';
import { ExplanationRepository, StoredExplanation } from './infra/explanation.repository';
import {
    AiOutcome,
    budgetTokens,
    COACH_FEATURE_MOVE_EXPLANATION,
    QUOTA_COUNTED_OUTCOMES,
    UsageRecorder,
} from './infra/usage-recorder';
import { groundingCorrection, schemaCorrection, withCorrection } from './prompts/correction';
import { renderMoveExplanation, RenderedPrompt } from './prompts/prompt-registry';

export interface ExplanationView {
    kind: ExplanationKind;
    content: MoveExplanation;
    createdAt: string;
}

export interface QuotaView {
    used: number;
    limit: number;
    remaining: number;
    resetsAt: string;
}

export interface ExplainResult {
    /** `cached`: served from Postgres, no quota used. `generated`: a new explanation (one generation used). */
    status: 'cached' | 'generated';
    moveIndex: number;
    explanation: ExplanationView;
    quota?: QuotaView;
}

export interface ExplainRequest {
    userId: string;
    gameId: string;
    moveIndex: number;
    kind: ExplanationKind;
    signal?: AbortSignal;
}

export interface MomentView {
    moveIndex: number;
    moveNumber: number;
    side: 'white' | 'black';
    classification: string;
    playedSan: string;
    explainable: boolean;
    /** Why the moment cannot be explained, when it cannot. */
    reason?: 'analysis_unusable';
    explanations: ExplanationView[];
}

export interface GameExplanationsView {
    gameId: string;
    enabled: boolean;
    kinds: readonly ExplanationKind[];
    moments: MomentView[];
}

export interface CoachStatusView {
    enabled: boolean;
    kinds: readonly ExplanationKind[];
    quota: QuotaView;
}

/** Everything needed to generate one explanation, computed before any lock or quota is touched. */
interface Job {
    userId: string;
    kind: ExplanationKind;
    positionAnalysisId: string;
    projected: MoveFactsResult;
    prompt: RenderedPrompt;
    cacheKey: string;
    model: string;
    signal?: AbortSignal;
}

interface Attempts {
    count: number;
    usage: LlmUsage;
    servedModel: string | null;
    fallbackUsed: boolean;
    costMicroUsd: number;
    latencyMs: number;
}

const ESTIMATED_CHARS_PER_TOKEN = 3;

function addUsage(a: LlmUsage, b: LlmUsage | undefined): LlmUsage {
    if (!b) return a;
    return {
        inputTokens: a.inputTokens + b.inputTokens,
        outputTokens: a.outputTokens + b.outputTokens,
        cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
        cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    };
}

function toView(e: StoredExplanation): ExplanationView {
    return { kind: e.kind, content: e.content, createdAt: e.createdAt.toISOString() };
}

/** Outcome stored in ai_requests for a final provider error. */
function outcomeFor(err: LlmError): AiOutcome {
    switch (err.category) {
        case 'refused':
            return 'refused';
        case 'truncated':
            return 'truncated';
        case 'invalid_output':
            return 'invalid_output';
        case 'timeout':
        case 'cancelled':
            return 'timeout';
        case 'rate_limited':
        case 'overloaded':
        case 'spend_limit':
            return 'rate_limited';
        default:
            return 'provider_error';
    }
}

/** HTTP-facing error for a final provider error. Provider details stay in logs and ai_requests. */
function coachErrorFor(err: LlmError): CoachError {
    switch (err.category) {
        case 'refused':
            return new CoachError('explanation_refused');
        case 'truncated':
        case 'invalid_output':
            return new CoachError('explanation_failed');
        case 'timeout':
            return new CoachError('provider_timeout');
        case 'cancelled':
            return new CoachError('cancelled');
        case 'rate_limited':
        case 'overloaded':
            return new CoachError('provider_busy', { retryAfterSeconds: secondsUntil(err.retryAfterMs ?? 10_000) });
        case 'connection':
        case 'provider_error':
            return new CoachError('provider_busy', { retryAfterSeconds: 10 });
        default:
            // disabled, authentication, permission, billing, spend_limit, not_found, invalid_request:
            // configuration or account problems the user cannot fix.
            return new CoachError('coach_unavailable');
    }
}

/**
 * The AI coach request lifecycle for one move explanation:
 *
 *  1. Load the user's own analysed game (404 / 409) and project the moment
 *     to anonymous MoveFacts. Stockfish data is the only chess input.
 *  2. Postgres cache lookup. A hit is returned without touching quota.
 *  3. De-duplication lock per cache key: concurrent identical requests wait
 *     for the first one's result instead of paying for their own.
 *  4. Under the lock: re-check the cache, check the circuit breaker, reserve
 *     one generation from the user's daily quota and an estimate from the
 *     global token budget.
 *  5. Provider call with native structured output; Zod validation and the
 *     grounding guard; one corrective retry for invalid or ungrounded output.
 *  6. Save (race-safe), record one ai_requests row, settle the token budget,
 *     refund the quota if the provider produced nothing, update the breaker.
 */
@Injectable()
export class CoachService {
    private readonly logger = new Logger(CoachService.name);
    readonly timing: CoachTiming;
    /** Clock; replaceable in tests. */
    now: () => number = Date.now;

    constructor(
        @Inject(LLM_PROVIDER) private readonly llm: LlmProvider,
        private readonly analyses: CoachAnalysisLoader,
        private readonly repo: ExplanationRepository,
        private readonly usage: UsageRecorder,
        private readonly limits: CoachLimits,
        private readonly locks: DedupLock,
        private readonly breakers: CircuitBreakers,
        @Inject(COACH_CONFIG) config: CoachConfig,
    ) {
        // Fails startup if the lock could expire during a generation.
        this.timing = computeCoachTiming(config.lockTtlMs, llm.capabilities.timeoutMs);
    }

    get enabled(): boolean {
        return this.llm.capabilities.enabled;
    }

    async status(userId: string): Promise<CoachStatusView> {
        const usage = await this.limits.userUsage(userId);
        return { enabled: this.enabled, kinds: EXPLANATION_KINDS, quota: { ...usage, resetsAt: usage.resetsAt.toISOString() } };
    }

    /** The game's coaching moments with the explanations already stored for them. Never calls the provider. */
    async listForGame(userId: string, gameId: string): Promise<GameExplanationsView> {
        const analysis = await this.analyses.load(gameId, userId);
        const model = this.enabled ? this.llm.describe().model : null;

        const entries = analysis.context.moments.map((moment) => {
            const positionAnalysisId = analysis.positionIdFor(moment.moveIndex);
            let projected: MoveFactsResult | null = null;
            try {
                projected = positionAnalysisId ? projectMoveFacts(analysis.context, moment.moveIndex) : null;
            } catch (err) {
                if (!(err instanceof MoveFactsError)) throw err;
            }
            return { moment, positionAnalysisId, projected };
        });

        const ids = entries.map((e) => e.positionAnalysisId).filter((id): id is string => !!id);
        const stored = await this.repo.findForPositions(ids);

        const moments = entries.map(({ moment, positionAnalysisId, projected }): MomentView => {
            const base = {
                moveIndex: moment.moveIndex,
                moveNumber: moment.moveNumber,
                side: moment.side,
                classification: moment.classification,
                playedSan: moment.played.san,
            };
            if (!projected || !positionAnalysisId) return { ...base, explainable: false, reason: 'analysis_unusable', explanations: [] };
            const prompts = new Map(EXPLANATION_KINDS.map((kind) => [kind, renderMoveExplanation(projected.facts, kind)]));
            const current = stored.filter((row) => {
                if (row.positionAnalysisId !== positionAnalysisId) return false;
                const prompt = prompts.get(row.kind)!;
                if (model) return row.cacheKey === this.cacheKey(positionAnalysisId, row.kind, prompt, projected.factsHash, model);
                // Provider off: still show explanations that match the current facts, prompt and schema.
                return (
                    row.factsHash === projected.factsHash &&
                    row.promptId === prompt.promptId &&
                    row.promptVersion === prompt.promptVersion &&
                    row.schemaVersion === EXPLANATION_SCHEMA_VERSION
                );
            });
            return { ...base, explainable: true, explanations: current.map(toView) };
        });

        return { gameId, enabled: this.enabled, kinds: EXPLANATION_KINDS, moments };
    }

    async explain(req: ExplainRequest): Promise<ExplainResult> {
        if (!(EXPLANATION_KINDS as readonly string[]).includes(req.kind)) throw new CoachError('invalid_request', { detail: 'Unknown explanation kind' });
        if (!Number.isSafeInteger(req.moveIndex) || req.moveIndex < 1) throw new CoachError('invalid_request', { detail: 'Invalid move index' });
        if (!this.enabled) throw new CoachError('coach_unavailable');

        const job = this.prepare(await this.analyses.load(req.gameId, req.userId), req);
        const hit = await this.repo.findByCacheKey(job.cacheKey);
        if (hit) return { status: 'cached', moveIndex: req.moveIndex, explanation: toView(hit) };
        return this.generateOnce(job, req.moveIndex);
    }

    private prepare(analysis: CoachAnalysis, req: ExplainRequest): Job {
        let projected: MoveFactsResult;
        try {
            projected = projectMoveFacts(analysis.context, req.moveIndex);
        } catch (err) {
            if (!(err instanceof MoveFactsError)) throw err;
            throw new CoachError(err.code === 'not_a_moment' ? 'move_not_explainable' : 'analysis_unusable');
        }
        const positionAnalysisId = analysis.positionIdFor(req.moveIndex);
        if (!positionAnalysisId) throw new CoachError('analysis_unusable');
        const model = this.llm.describe().model;
        if (!model) throw new CoachError('coach_unavailable');
        // Only MoveFacts reach the prompt: no names, ids, PGN tags, comments or request text.
        const prompt = renderMoveExplanation(projected.facts, req.kind);
        return {
            userId: req.userId,
            kind: req.kind,
            positionAnalysisId,
            projected,
            prompt,
            cacheKey: this.cacheKey(positionAnalysisId, req.kind, prompt, projected.factsHash, model),
            model,
            signal: req.signal,
        };
    }

    private cacheKey(positionAnalysisId: string, kind: ExplanationKind, prompt: RenderedPrompt, factsHash: string, model: string) {
        return explanationCacheKey({
            positionAnalysisId,
            kind,
            promptId: prompt.promptId,
            promptVersion: prompt.promptVersion,
            schemaVersion: EXPLANATION_SCHEMA_VERSION,
            provider: this.llm.id,
            model,
            factsHash,
        });
    }

    /** One generation per cache key across all instances; everyone else waits for its result. */
    private async generateOnce(job: Job, moveIndex: number): Promise<ExplainResult> {
        const lookup = () => this.repo.findByCacheKey(job.cacheKey);
        for (let round = 0; round < 2; round++) {
            const lock = await this.locks.acquire(job.cacheKey, this.timing.lockTtlMs);
            if (lock.status === 'busy') {
                const waited = await this.locks.waitForResult(job.cacheKey, lookup);
                if (waited.status === 'ready') return { status: 'cached', moveIndex, explanation: toView(waited.value) };
                if (waited.status === 'timeout') throw new CoachError('generation_in_progress', { retryAfterSeconds: 5 });
                continue; // holder finished without a result: try to take over
            }
            const acquiredAt = this.now();
            try {
                const again = await lookup();
                if (again) return { status: 'cached', moveIndex, explanation: toView(again) };
                return await this.generateLocked(job, moveIndex, acquiredAt);
            } finally {
                await lock.release().catch(() => false);
            }
        }
        throw new CoachError('generation_in_progress', { retryAfterSeconds: 5 });
    }

    private async generateLocked(job: Job, moveIndex: number, acquiredAt: number): Promise<ExplainResult> {
        const breaker = this.breakers.for(this.llm.id);
        const decision: CircuitDecision = await breaker.check();
        if (decision.status === 'open') throw new CoachError('provider_busy', { retryAfterSeconds: secondsUntil(decision.retryAfterMs) });

        const quota: UserQuotaReservation = await this.limits.reserveUserGeneration(job.userId);
        if (quota.status === 'exceeded') {
            throw new CoachError('quota_exceeded', { resetsAt: quota.resetsAt, retryAfterSeconds: secondsUntil(quota.resetsAt.getTime() - this.now()) });
        }

        let tokens: TokenReservation;
        try {
            tokens = await this.limits.reserveTokens(this.estimateTokens(job));
        } catch (err) {
            await this.limits.refundUserGeneration(quota).catch(() => undefined);
            throw err;
        }
        if (tokens.status === 'exceeded') {
            await this.limits.refundUserGeneration(quota);
            throw new CoachError('budget_exhausted', { resetsAt: tokens.resetsAt, retryAfterSeconds: secondsUntil(tokens.resetsAt.getTime() - this.now()) });
        }

        const attempts: Attempts = { count: 0, usage: { ...ZERO_USAGE }, servedModel: null, fallbackUsed: false, costMicroUsd: 0, latencyMs: 0 };
        let value: MoveExplanation | null = null;
        let finalError: LlmError | null = null;
        let violations: Violation[] = [];
        let user = job.prompt.user;

        for (let attempt = 1; attempt <= this.timing.maxAttempts; attempt++) {
            const left = acquiredAt + this.timing.generationBudgetMs - this.now();
            const timeoutMs = Math.min(this.timing.attemptTimeoutMs, left);
            if (attempt > 1 && timeoutMs < 1_000) break; // no safe time left for a retry under the lock
            attempts.count = attempt;
            try {
                const result = await this.llm.generateStructured({
                    system: job.prompt.system,
                    user,
                    output: { name: MOVE_EXPLANATION_SCHEMA_NAME, jsonSchema: moveExplanationJsonSchema, validate: parseMoveExplanation },
                    maxOutputTokens: this.llm.capabilities.maxOutputTokens,
                    timeoutMs: Math.max(1, timeoutMs),
                    signal: job.signal,
                });
                attempts.usage = addUsage(attempts.usage, result.usage);
                attempts.servedModel = result.servedModel;
                attempts.fallbackUsed ||= result.fallbackUsed;
                attempts.costMicroUsd += result.costMicroUsd ?? 0;
                attempts.latencyMs += result.latencyMs;
                const grounding = checkGrounding(result.value, job.projected);
                if (grounding.status === 'grounded') {
                    value = result.value;
                    finalError = null;
                    violations = [];
                    break;
                }
                violations = grounding.violations;
                user = withCorrection(job.prompt.user, groundingCorrection(violations));
            } catch (err) {
                if (!(err instanceof LlmError)) throw err;
                attempts.usage = addUsage(attempts.usage, err.usage);
                attempts.servedModel = err.servedModel ?? attempts.servedModel;
                attempts.fallbackUsed ||= err.fallbackUsed;
                finalError = err;
                violations = [];
                if (err.category !== 'invalid_output') break; // only validation failures are retried
                user = withCorrection(job.prompt.user, schemaCorrection(err.issues ?? []));
            }
        }

        const outcome: AiOutcome = value ? 'success' : finalError ? outcomeFor(finalError) : 'ungrounded';
        const errorCode = value
            ? null
            : finalError
              ? finalError.category === 'refused' && finalError.refusalCategory
                  ? `refused:${finalError.refusalCategory}`
                  : finalError.category
              : `ungrounded:${[...new Set(violations.map((v) => v.type))].join(',')}`;

        let saved: StoredExplanation | null = null;
        let saveError: unknown = null;
        if (value) {
            try {
                const result = await this.repo.save({
                    positionAnalysisId: job.positionAnalysisId,
                    cacheKey: job.cacheKey,
                    kind: job.kind,
                    promptId: job.prompt.promptId,
                    promptVersion: job.prompt.promptVersion,
                    schemaVersion: EXPLANATION_SCHEMA_VERSION,
                    provider: this.llm.id,
                    model: attempts.servedModel ?? job.model,
                    factsHash: job.projected.factsHash,
                    content: value,
                    inputTokens: attempts.usage.inputTokens + attempts.usage.cacheReadTokens + attempts.usage.cacheWriteTokens,
                    outputTokens: attempts.usage.outputTokens,
                });
                saved = result.status === 'position_missing' ? null : result.explanation;
                if (result.status === 'position_missing') saveError = new CoachError('analysis_changed');
            } catch (err) {
                saveError = err;
            }
        }

        await this.account(job, quota, tokens, outcome, errorCode, attempts);
        await this.updateBreaker(breaker, value, finalError, attempts);

        this.logger.log(
            `explanation ${outcome}: kind=${job.kind} attempts=${attempts.count} latencyMs=${attempts.latencyMs} ` +
                `tokens=${budgetTokens(attempts.usage)} model=${attempts.servedModel ?? job.model}${attempts.fallbackUsed ? ' (fallback)' : ''}` +
                (errorCode ? ` error=${errorCode}` : ''),
        );

        if (saveError) throw saveError;
        if (saved) {
            const used = quota.used;
            return {
                status: 'generated',
                moveIndex,
                explanation: toView(saved),
                quota: { used, limit: quota.limit, remaining: Math.max(0, quota.limit - used), resetsAt: quota.resetsAt.toISOString() },
            };
        }
        throw finalError ? coachErrorFor(finalError) : new CoachError('explanation_failed');
    }

    /** One usage row per request; record before settling so a rebuilt counter includes it. */
    private async account(job: Job, quota: UserQuotaReservation, tokens: TokenReservation, outcome: AiOutcome, errorCode: string | null, a: Attempts) {
        const servedModel = a.servedModel ?? job.model;
        await this.usage.record({
            userId: job.userId,
            positionAnalysisId: job.positionAnalysisId,
            feature: COACH_FEATURE_MOVE_EXPLANATION,
            kind: job.kind,
            provider: this.llm.id,
            model: servedModel,
            requestedModel: job.model,
            fallbackUsed: a.fallbackUsed,
            promptId: job.prompt.promptId,
            promptVersion: job.prompt.promptVersion,
            cacheKey: job.cacheKey,
            outcome,
            errorCode,
            attempts: Math.max(1, a.count),
            ...a.usage,
            costMicroUsd: a.costMicroUsd,
            latencyMs: a.latencyMs,
        });
        await Promise.all([
            this.limits.settleTokens(tokens, budgetTokens(a.usage)).catch((e) => this.logger.warn(`token settle failed: ${(e as Error).message}`)),
            QUOTA_COUNTED_OUTCOMES.includes(outcome)
                ? Promise.resolve()
                : this.limits.refundUserGeneration(quota).catch((e) => this.logger.warn(`quota refund failed: ${(e as Error).message}`)),
        ]);
    }

    /** Content problems mean the provider is healthy; only outages count against the breaker. */
    private async updateBreaker(breaker: ReturnType<CircuitBreakers['for']>, value: MoveExplanation | null, err: LlmError | null, a: Attempts) {
        try {
            if (err?.isProviderFailure) await breaker.recordFailure();
            else if (value || (a.count > 0 && err?.category !== 'cancelled')) await breaker.recordSuccess();
        } catch (e) {
            this.logger.warn(`circuit update failed: ${(e as Error).message}`);
        }
    }

    /** Upper bound for the budget reservation: every attempt at full output. */
    private estimateTokens(job: Job): number {
        const input = Math.ceil((job.prompt.system.length + job.prompt.user.length * 1.5) / ESTIMATED_CHARS_PER_TOKEN);
        return (input + this.llm.capabilities.maxOutputTokens) * this.timing.maxAttempts;
    }
}
