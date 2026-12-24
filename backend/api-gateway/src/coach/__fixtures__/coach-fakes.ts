import { CoachingContext } from '../../analysis/coaching/coaching-context';
import { LlmError, LlmErrorCategory } from '../../llm/llm-error';
import { LlmCapabilities, LlmProvider, StructuredRequest, StructuredResult } from '../../llm/llm.types';
import { CoachAnalysis, CoachAnalysisLoader } from '../coach-analysis.loader';
import { CoachError } from '../coach.errors';
import { MoveExplanation } from '../domain/explanation.schema';
import { ExplanationRepository, NewExplanation, SaveResult, StoredExplanation } from '../infra/explanation.repository';
import { AiRequestEntry, QUOTA_COUNTED_OUTCOMES, UsageRecorder, budgetTokens } from '../infra/usage-recorder';

export const USER = '00000000-0000-4000-8000-000000000001';
export const GAME = '00000000-0000-4000-8000-0000000000aa';

/** A valid, grounded explanation of 2. g4?? (fixture moment 3). */
export const G4_EXPLANATION: MoveExplanation = {
    summary: 'Pushing the g-pawn a second time opened the diagonal to the white king.',
    whatWasMissed: 'Black answers with Qh4, and that is checkmate.',
    whyBestIsBetter: 'Playing e4 develops and keeps the king safe.',
    concept: 'king_safety',
    lesson: 'Before moving pawns in front of your king, check which diagonals open.',
    referencedMoves: ['g4', 'Qh4', 'e4'],
};

export type Step = (req: StructuredRequest<any>, call: number) => Promise<StructuredResult<any>>;

export const reply =
    (value: unknown, extra: Partial<StructuredResult<any>> = {}): Step =>
    async (req) => {
        const checked = req.output.validate(value);
        if (checked.status !== 'valid') {
            throw new LlmError('invalid_output', { provider: 'fake', issues: checked.issues, usage: usage(100, 50), servedModel: 'fake-model' });
        }
        return {
            value: checked.value,
            usage: usage(400, 120),
            provider: 'fake',
            model: 'fake-model',
            servedModel: 'fake-model',
            fallbackUsed: false,
            costMicroUsd: 1_000,
            latencyMs: 25,
            requestId: 'req_fake',
            ...extra,
        };
    };

export const fail =
    (category: LlmErrorCategory, extra: ConstructorParameters<typeof LlmError>[1] extends infer D ? Partial<D> : never = {}): Step =>
    async () => {
        throw new LlmError(category, { provider: 'fake', ...extra });
    };

export const usage = (input: number, output: number) => ({ inputTokens: input, outputTokens: output, cacheReadTokens: 0, cacheWriteTokens: 0 });

/** Scripted provider: each call runs the next step; records every request it received. */
export class FakeLlmProvider implements LlmProvider {
    readonly id = 'fake';
    readonly requests: StructuredRequest<any>[] = [];
    capabilities: LlmCapabilities = {
        enabled: true,
        structuredOutput: 'native',
        promptCaching: true,
        refusalFallback: false,
        cancellation: true,
        maxOutputTokens: 1_000,
        timeoutMs: 30_000,
    };
    private steps: Step[] = [];

    constructor(private readonly model: string | null = 'fake-model') {}

    script(...steps: Step[]) {
        this.steps.push(...steps);
        return this;
    }

    disable() {
        this.capabilities = { ...this.capabilities, enabled: false };
        return this;
    }

    describe() {
        return { provider: this.id, model: this.capabilities.enabled ? this.model : null, capabilities: this.capabilities };
    }

    async generateStructured<T>(req: StructuredRequest<T>): Promise<StructuredResult<T>> {
        this.requests.push(req);
        const step = this.steps.shift();
        if (!step) throw new Error('FakeLlmProvider: no scripted response left');
        return step(req, this.requests.length);
    }
}

/** In-memory ExplanationRepository with the same unique-key and missing-position semantics. */
export class MemoryExplanationRepository {
    readonly rows = new Map<string, StoredExplanation>();
    readonly deletedPositions = new Set<string>();
    private seq = 0;

    async findByCacheKey(key: string) {
        return this.rows.get(key) ?? null;
    }

    async findForPositions(ids: string[]) {
        return [...this.rows.values()].filter((r) => ids.includes(r.positionAnalysisId));
    }

    async save(input: NewExplanation): Promise<SaveResult> {
        if (this.deletedPositions.has(input.positionAnalysisId)) return { status: 'position_missing' };
        const existing = this.rows.get(input.cacheKey);
        if (existing) return { status: 'existing', explanation: existing };
        const row: StoredExplanation = { ...input, id: `expl-${++this.seq}`, createdAt: new Date('2026-12-24T12:00:00Z') };
        this.rows.set(input.cacheKey, row);
        return { status: 'created', explanation: row };
    }

    asRepository() {
        return this as unknown as ExplanationRepository;
    }
}

/** In-memory UsageRecorder; seeds quotas and budgets from its own rows like the real one. */
export class MemoryUsageRecorder {
    readonly rows: AiRequestEntry[] = [];

    async record(entry: AiRequestEntry) {
        this.rows.push(entry);
        return { status: 'recorded' as const };
    }

    async countUserGenerationsSince(userId: string) {
        return this.rows.filter((r) => r.userId === userId && QUOTA_COUNTED_OUTCOMES.includes(r.outcome)).length;
    }

    async sumBudgetTokensSince() {
        return this.rows.reduce((sum, r) => sum + budgetTokens(r), 0);
    }

    asRecorder() {
        return this as unknown as UsageRecorder;
    }
}

export class FakeAnalysisLoader {
    calls = 0;
    constructor(
        private readonly context: CoachingContext | null,
        private readonly owner = USER,
        private readonly gameId = GAME,
    ) {}

    async load(gameId: string, userId: string): Promise<CoachAnalysis> {
        this.calls++;
        if (gameId !== this.gameId || userId !== this.owner) throw new CoachError('game_not_found');
        if (!this.context) throw new CoachError('not_analysed');
        return { context: this.context, positionIdFor: (i) => `pos-${i}` };
    }

    asLoader() {
        return this as unknown as CoachAnalysisLoader;
    }
}
