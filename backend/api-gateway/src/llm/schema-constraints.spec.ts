import { betaJSONSchemaOutputFormat } from '@anthropic-ai/sdk/helpers/beta/json-schema';
import { moveExplanationJsonSchema, parseMoveExplanation } from '../coach/domain/explanation.schema';

/**
 * Structured outputs do not enforce every JSON Schema keyword: the SDK moves
 * unsupported ones (string lengths, array sizes, ...) into the description,
 * where they are only a hint to the model. This test finds every keyword the
 * transform demoted and proves our Zod validation still rejects a reply that
 * violates it, so no constraint is silently lost.
 */
const VALID = {
    summary: 'g4 opens the king.',
    whatWasMissed: 'Qh4 is mate.',
    whyBestIsBetter: 'e4 keeps the diagonal closed.',
    concept: 'king_safety',
    lesson: 'Check diagonals first.',
    referencedMoves: ['g4', 'Qh4#', 'e4'],
};

type Path = (string | number)[];
interface Demoted {
    path: Path;
    keyword: string;
    value: number;
}

function demotedConstraints(node: any, path: Path = [], out: Demoted[] = []): Demoted[] {
    const m = typeof node?.description === 'string' ? node.description.match(/\{([^}]*)\}\s*$/) : null;
    if (m) {
        for (const part of m[1].split(',')) {
            const [k, v] = part.split(':').map((x: string) => x.trim());
            if (k && v !== undefined) out.push({ path, keyword: k, value: Number(v) });
        }
    }
    for (const [k, child] of Object.entries(node?.properties ?? {})) demotedConstraints(child, [...path, k], out);
    if (node?.items) demotedConstraints(node.items, [...path, 0], out);
    return out;
}

function violate(base: any, { path, keyword, value }: Demoted): any {
    const copy = structuredClone(base);
    const parentPath = path.slice(0, -1);
    const leaf = path[path.length - 1];
    let parent = copy;
    for (const p of parentPath) parent = parent[p];
    const current = parent[leaf];
    const bad: Record<string, () => unknown> = {
        maxLength: () => 'x'.repeat(value + 1),
        minLength: () => ''.padEnd(Math.max(0, value - 1), 'x') || '   ',
        maxItems: () => Array.from({ length: value + 1 }, () => (Array.isArray(current) ? current[0] : 'x')),
        minItems: () => [],
    };
    if (!bad[keyword]) throw new Error(`no violation generator for ${keyword}`);
    parent[leaf] = bad[keyword]();
    return copy;
}

describe('schema constraints the API does not enforce', () => {
    const sent = betaJSONSchemaOutputFormat(moveExplanationJsonSchema as any).schema as any;
    const demoted = demotedConstraints(sent);

    it('the reference reply is valid', () => {
        expect(parseMoveExplanation(VALID)).toMatchObject({ status: 'valid' });
    });

    it('finds the demoted length and size limits', () => {
        const names = demoted.map((d) => `${d.path.join('.')}:${d.keyword}`);
        expect(names).toEqual(expect.arrayContaining(['summary:maxLength', 'lesson:maxLength', 'referencedMoves:maxItems', 'referencedMoves.0:maxLength']));
    });

    it.each(
        demotedConstraints(betaJSONSchemaOutputFormat(moveExplanationJsonSchema as any).schema as any).map((d) => [`${d.path.join('.')} ${d.keyword} ${d.value}`, d]),
    )('Zod still rejects a reply violating %s', (_name, d) => {
        expect(parseMoveExplanation(violate(VALID, d as Demoted))).toMatchObject({ status: 'invalid' });
    });

    it('keeps the keywords the API does enforce in the schema itself', () => {
        expect(sent.additionalProperties).toBe(false);
        expect([...sent.required].sort()).toEqual(Object.keys(VALID).sort());
        expect(sent.properties.concept.enum.length).toBeGreaterThan(10);
    });
});
