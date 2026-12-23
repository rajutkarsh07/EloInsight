import { ExplanationCacheKeyParts, explanationCacheKey } from './cache-key';

const parts = (): ExplanationCacheKeyParts => ({
    positionAnalysisId: '11111111-2222-3333-4444-555555555555',
    kind: 'standard',
    promptId: 'move-explanation',
    promptVersion: 1,
    schemaVersion: 1,
    provider: 'anthropic',
    model: 'claude-opus-5-5',
    factsHash: 'a'.repeat(64),
});

describe('explanationCacheKey', () => {
    it('is deterministic and namespaced', () => {
        const key = explanationCacheKey(parts());
        expect(key).toMatch(/^coach:expl:v1:[0-9a-f]{64}$/);
        expect(explanationCacheKey(parts())).toBe(key);
    });

    it('does not depend on property order', () => {
        const p = parts();
        const reordered = Object.fromEntries(Object.entries(p).reverse()) as ExplanationCacheKeyParts;
        expect(explanationCacheKey(reordered)).toBe(explanationCacheKey(p));
    });

    it.each<[keyof ExplanationCacheKeyParts, unknown]>([
        ['positionAnalysisId', 'other-row'],
        ['kind', 'simpler'],
        ['promptVersion', 2],
        ['schemaVersion', 2],
        ['provider', 'openai'],
        ['model', 'claude-haiku-5-5'],
        ['factsHash', 'b'.repeat(64)],
    ])('changes when %s changes', (field, value) => {
        expect(explanationCacheKey({ ...parts(), [field]: value } as ExplanationCacheKeyParts))
            .not.toBe(explanationCacheKey(parts()));
    });

    it('requires every part', () => {
        expect(() => explanationCacheKey({ ...parts(), model: '' })).toThrow(/model/);
    });
});
