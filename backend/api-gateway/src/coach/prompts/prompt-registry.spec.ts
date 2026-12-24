import { EXPLANATION_KINDS } from '../domain/explanation.schema';
import { projectMoveFacts } from '../domain/move-facts';
import { stableStringify } from '../domain/stable-hash';
import { PERSONAL, g4Blunder, makeContext } from '../domain/__fixtures__/contexts';
import { MOVE_EXPLANATION_PROMPT_ID, getPrompt, listPrompts, promptHash, renderMoveExplanation } from './prompt-registry';

/**
 * Pinned content hashes. If this fails you edited a released prompt:
 * add a new version instead (then pin its hash here).
 */
const PINNED: Record<string, string> = {
    'move-explanation@1': 'ef04d0a4399f2a585df41f844c706299ebd432aa00bf106d4e9c5bc0044e0dda',
};

describe('prompt registry', () => {
    it('released prompts match their pinned hashes', () => {
        for (const p of listPrompts()) {
            expect(`${p.id}@${p.version}:${p.hash}`).toBe(`${p.id}@${p.version}:${PINNED[`${p.id}@${p.version}`]}`);
        }
    });

    it('returns the latest version by default and rejects unknown ids or versions', () => {
        expect(getPrompt(MOVE_EXPLANATION_PROMPT_ID).version).toBe(1);
        expect(() => getPrompt('nope')).toThrow(/Unknown prompt/);
        expect(() => getPrompt(MOVE_EXPLANATION_PROMPT_ID, 99)).toThrow(/Unknown prompt version/);
    });

    it('has an instruction for every explanation kind', () => {
        const template = getPrompt(MOVE_EXPLANATION_PROMPT_ID);
        for (const kind of EXPLANATION_KINDS) expect(template.kinds[kind]).toBeTruthy();
    });
});

describe('renderMoveExplanation', () => {
    const { facts } = projectMoveFacts(makeContext([g4Blunder()]), 3);

    it('renders the kind instruction and the facts, deterministically', () => {
        const a = renderMoveExplanation(facts, 'simpler');
        expect(a.user).toContain(getPrompt(MOVE_EXPLANATION_PROMPT_ID).kinds.simpler);
        expect(a.user).toContain(`<facts>\n${stableStringify(facts)}\n</facts>`);
        expect(a).toMatchObject({ promptId: 'move-explanation', promptVersion: 1, promptHash: promptHash(getPrompt(MOVE_EXPLANATION_PROMPT_ID)) });
        expect(renderMoveExplanation(facts, 'simpler')).toEqual(a);
    });

    it('keeps the system prompt identical across kinds and moves (cacheable)', () => {
        expect(renderMoveExplanation(facts, 'standard').system).toBe(renderMoveExplanation(facts, 'deeper').system);
    });

    it('contains no identifying information and no PGN', () => {
        const { system, user } = renderMoveExplanation(facts, 'standard');
        for (const secret of Object.values(PERSONAL)) {
            expect(system + user).not.toContain(secret);
        }
        expect(user).not.toMatch(/1\.\s*f3/);
    });

    it('rejects an unknown kind', () => {
        expect(() => renderMoveExplanation(facts, 'jailbreak' as any)).toThrow(/Unknown explanation kind/);
    });
});
