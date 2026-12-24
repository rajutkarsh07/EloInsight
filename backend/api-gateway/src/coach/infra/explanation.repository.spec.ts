import { Logger } from '@nestjs/common';
import { ExplanationRepository, NewExplanation } from './explanation.repository';

const CONTENT = {
    summary: 'g4 weakens the king and lets Black mate at once.',
    whatWasMissed: 'After g4, Qh4 is checkmate because the e1-h4 diagonal is open.',
    whyBestIsBetter: 'Nc3 develops a piece and keeps the diagonal closed.',
    concept: 'king_safety',
    lesson: 'Before pushing pawns in front of your king, check which diagonals open.',
    referencedMoves: ['g4', 'Qh4#', 'Nc3'],
};

function input(overrides: Partial<NewExplanation> = {}): NewExplanation {
    return {
        positionAnalysisId: '11111111-1111-1111-1111-111111111111',
        cacheKey: 'coach:expl:v1:' + 'a'.repeat(64),
        kind: 'standard',
        promptId: 'move-explanation',
        promptVersion: 1,
        schemaVersion: 1,
        provider: 'anthropic',
        model: 'claude-opus-5-5',
        factsHash: 'f'.repeat(64),
        content: CONTENT as NewExplanation['content'],
        inputTokens: 900,
        outputTokens: 180,
        ...overrides,
    };
}

function row(overrides: Record<string, unknown> = {}) {
    return { id: 'row-1', createdAt: new Date('2026-12-24T10:00:00Z'), ...input(), ...overrides };
}

function prismaError(code: string) {
    return Object.assign(new Error(`prisma ${code}`), { code, name: 'PrismaClientKnownRequestError' });
}

function makeRepo() {
    const moveExplanation = { findUnique: jest.fn(), findMany: jest.fn(), create: jest.fn() };
    const repo = new ExplanationRepository({ moveExplanation } as any);
    return { repo, moveExplanation };
}

describe('ExplanationRepository', () => {
    let warn: jest.SpyInstance;
    beforeEach(() => {
        warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    });
    afterEach(() => warn.mockRestore());

    describe('findByCacheKey (cache lookups)', () => {
        it('returns a stored explanation on a hit', async () => {
            const { repo, moveExplanation } = makeRepo();
            moveExplanation.findUnique.mockResolvedValue(row());
            const hit = await repo.findByCacheKey(input().cacheKey);
            expect(moveExplanation.findUnique).toHaveBeenCalledWith({ where: { cacheKey: input().cacheKey } });
            expect(hit).toMatchObject({ id: 'row-1', kind: 'standard', content: CONTENT });
        });

        it('returns null on a miss and for an empty key', async () => {
            const { repo, moveExplanation } = makeRepo();
            moveExplanation.findUnique.mockResolvedValue(null);
            await expect(repo.findByCacheKey(input().cacheKey)).resolves.toBeNull();
            await expect(repo.findByCacheKey('')).resolves.toBeNull();
            expect(moveExplanation.findUnique).toHaveBeenCalledTimes(1);
        });

        it('treats a row whose content no longer matches the schema as a miss', async () => {
            const { repo, moveExplanation } = makeRepo();
            moveExplanation.findUnique.mockResolvedValue(row({ content: { summary: 'old shape' } }));
            await expect(repo.findByCacheKey(input().cacheKey)).resolves.toBeNull();
            expect(warn).toHaveBeenCalledWith(expect.stringContaining('row-1'));
            moveExplanation.findUnique.mockResolvedValue(row({ kind: 'retired-kind' }));
            await expect(repo.findByCacheKey(input().cacheKey)).resolves.toBeNull();
        });
    });

    describe('findForPositions', () => {
        it('de-duplicates ids, filters by kind and drops invalid rows', async () => {
            const { repo, moveExplanation } = makeRepo();
            moveExplanation.findMany.mockResolvedValue([row(), row({ id: 'bad', content: {} })]);
            const out = await repo.findForPositions(['p1', 'p1', 'p2', ''], 'simpler');
            expect(moveExplanation.findMany).toHaveBeenCalledWith({
                where: { positionAnalysisId: { in: ['p1', 'p2'] }, kind: 'simpler' },
                orderBy: { createdAt: 'asc' },
            });
            expect(out.map((e) => e.id)).toEqual(['row-1']);
        });

        it('skips the query for no ids and caps very large lookups', async () => {
            const { repo, moveExplanation } = makeRepo();
            await expect(repo.findForPositions([])).resolves.toEqual([]);
            expect(moveExplanation.findMany).not.toHaveBeenCalled();
            await expect(repo.findForPositions(Array.from({ length: 501 }, (_, i) => `p${i}`))).rejects.toThrow(RangeError);
        });
    });

    describe('save', () => {
        it('stores a valid explanation', async () => {
            const { repo, moveExplanation } = makeRepo();
            moveExplanation.create.mockResolvedValue(row());
            const result = await repo.save(input());
            expect(result).toMatchObject({ status: 'created', explanation: { id: 'row-1' } });
            const data = moveExplanation.create.mock.calls[0][0].data;
            expect(data).toMatchObject({ cacheKey: input().cacheKey, kind: 'standard', content: CONTENT, inputTokens: 900 });
        });

        it('returns the existing row when a concurrent request stored the same key first', async () => {
            const { repo, moveExplanation } = makeRepo();
            moveExplanation.create.mockRejectedValue(prismaError('P2002'));
            moveExplanation.findUnique.mockResolvedValue(row({ id: 'winner' }));
            await expect(repo.save(input())).resolves.toMatchObject({ status: 'existing', explanation: { id: 'winner' } });
        });

        it('reports position_missing when the position was deleted (game deleted or re-analysed)', async () => {
            const { repo, moveExplanation } = makeRepo();
            moveExplanation.create.mockRejectedValue(prismaError('P2003'));
            await expect(repo.save(input())).resolves.toEqual({ status: 'position_missing' });

            moveExplanation.create.mockRejectedValue(prismaError('P2002'));
            moveExplanation.findUnique.mockResolvedValue(null); // winner vanished with its position
            await expect(repo.save(input())).resolves.toEqual({ status: 'position_missing' });
        });

        it('re-throws unexpected database errors', async () => {
            const { repo, moveExplanation } = makeRepo();
            moveExplanation.create.mockRejectedValue(new Error('connection reset'));
            await expect(repo.save(input())).rejects.toThrow('connection reset');
        });

        it('refuses to store content that does not match the schema', async () => {
            const { repo, moveExplanation } = makeRepo();
            await expect(repo.save(input({ content: { summary: 'x' } as any }))).rejects.toThrow(TypeError);
            await expect(repo.save(input({ content: { ...CONTENT, extra: 1 } as any }))).rejects.toThrow(TypeError);
            expect(moveExplanation.create).not.toHaveBeenCalled();
        });
    });
});
