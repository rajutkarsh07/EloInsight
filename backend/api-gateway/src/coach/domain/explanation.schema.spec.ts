import {
    CHESS_CONCEPTS,
    EXPLANATION_LIMITS,
    moveExplanationJsonSchema,
    parseMoveExplanation,
} from './explanation.schema';

export const validExplanation = () => ({
    summary: 'g4 weakens your king and allows an immediate checkmate.',
    whatWasMissed: 'After g4 the diagonal to your king is open, so Qh4# ends the game.',
    whyBestIsBetter: 'e4 takes the center and keeps your king safe.',
    concept: 'king_safety',
    lesson: 'Before pushing pawns in front of your king, check which lines you open.',
    referencedMoves: ['g4', 'Qh4#', 'e4'],
});

describe('MoveExplanationSchema', () => {
    it('accepts a valid explanation and trims text', () => {
        const result = parseMoveExplanation({ ...validExplanation(), summary: '  padded  ' });
        expect(result).toEqual({ status: 'valid', value: expect.objectContaining({ summary: 'padded' }) });
    });

    it('allows an empty whatWasMissed for good moves', () => {
        expect(parseMoveExplanation({ ...validExplanation(), whatWasMissed: '' }).status).toBe('valid');
    });

    it.each([
        ['an extra field', { evaluation: '+3.2' }],
        ['an unknown concept', { concept: 'magic' }],
        ['a missing summary', { summary: '' }],
        ['an over-long lesson', { lesson: 'x'.repeat(EXPLANATION_LIMITS.lesson + 1) }],
        ['too many moves', { referencedMoves: Array(EXPLANATION_LIMITS.referencedMoves + 1).fill('e4') }],
        ['a non-string field', { summary: 42 }],
    ])('rejects %s', (_label, patch) => {
        const result = parseMoveExplanation({ ...validExplanation(), ...patch });
        expect(result.status).toBe('invalid');
        if (result.status === 'invalid') expect(result.issues.length).toBeGreaterThan(0);
    });

    it('rejects non-objects', () => {
        expect(parseMoveExplanation('a string').status).toBe('invalid');
        expect(parseMoveExplanation(null).status).toBe('invalid');
    });
});

describe('moveExplanationJsonSchema', () => {
    const schema = moveExplanationJsonSchema as any;

    it('is a closed object with every field required', () => {
        expect(schema.type).toBe('object');
        expect(schema.additionalProperties).toBe(false);
        expect([...schema.required].sort()).toEqual(
            ['concept', 'lesson', 'referencedMoves', 'summary', 'whatWasMissed', 'whyBestIsBetter'],
        );
    });

    it('uses only portable types: no numbers, unions or references', () => {
        const json = JSON.stringify(schema);
        expect(json).not.toMatch(/"type":"(number|integer)"/);
        expect(json).not.toMatch(/anyOf|oneOf|allOf|\$ref/);
        expect(schema.properties.concept.enum).toEqual([...CHESS_CONCEPTS]);
    });
});
