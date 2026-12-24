/**
 * The structured output a coaching model must return.
 *
 * The same Zod schema is (a) exported as JSON Schema for every provider's
 * structured-output feature and (b) used to validate every reply, whatever
 * the provider guarantees. It is deliberately portable: strings, enums and
 * arrays of strings only, no unions or recursion, and no numeric fields
 * (evaluations are never model output).
 */

import { z } from 'zod';

/** Bump when the schema changes; part of the explanation cache key. */
export const EXPLANATION_SCHEMA_VERSION = 1;

export const EXPLANATION_KINDS = ['standard', 'simpler', 'deeper', 'concept'] as const;
export type ExplanationKind = (typeof EXPLANATION_KINDS)[number];

export const CHESS_CONCEPTS = [
    'hanging_piece',
    'fork',
    'pin',
    'skewer',
    'discovered_attack',
    'double_attack',
    'back_rank',
    'mating_attack',
    'king_safety',
    'trapped_piece',
    'removing_the_defender',
    'deflection',
    'overloaded_piece',
    'zwischenzug',
    'sacrifice',
    'promotion',
    'material_trade',
    'piece_activity',
    'development',
    'center_control',
    'pawn_structure',
    'weak_squares',
    'space_advantage',
    'initiative',
    'prophylaxis',
    'endgame_technique',
    'opening_principles',
    'missed_win',
    'other',
] as const;
export type ChessConcept = (typeof CHESS_CONCEPTS)[number];

export const EXPLANATION_LIMITS = {
    summary: 400,
    whatWasMissed: 500,
    whyBestIsBetter: 500,
    lesson: 300,
    referencedMoves: 12,
    moveLength: 12,
} as const;

export const MoveExplanationSchema = z
    .object({
        summary: z.string().trim().min(1).max(EXPLANATION_LIMITS.summary)
            .describe('One or two sentences: what happened on this move and why it matters.'),
        whatWasMissed: z.string().trim().max(EXPLANATION_LIMITS.whatWasMissed)
            .describe('What the player overlooked. Empty when the move was good.'),
        whyBestIsBetter: z.string().trim().max(EXPLANATION_LIMITS.whyBestIsBetter)
            .describe("Why the engine's move is stronger, or why the move played was the engine's choice."),
        concept: z.enum(CHESS_CONCEPTS)
            .describe('The main tactical or positional idea involved.'),
        lesson: z.string().trim().min(1).max(EXPLANATION_LIMITS.lesson)
            .describe('One practical takeaway the player can reuse in future games.'),
        referencedMoves: z.array(z.string().trim().min(1).max(EXPLANATION_LIMITS.moveLength))
            .max(EXPLANATION_LIMITS.referencedMoves)
            .describe('Every move mentioned above, in SAN, copied exactly from the facts.'),
    })
    .strict();

export type MoveExplanation = z.infer<typeof MoveExplanationSchema>;

/** JSON Schema for providers' structured-output features (draft 2020-12). */
export const moveExplanationJsonSchema = z.toJSONSchema(MoveExplanationSchema, { target: 'draft-2020-12' });

export const MOVE_EXPLANATION_SCHEMA_NAME = 'move_explanation';

export type ParseResult =
    | { status: 'valid'; value: MoveExplanation }
    | { status: 'invalid'; issues: string[] };

/** Validate untrusted model output against the schema. */
export function parseMoveExplanation(raw: unknown): ParseResult {
    const result = MoveExplanationSchema.safeParse(raw);
    if (result.success) return { status: 'valid', value: result.data };
    return {
        status: 'invalid',
        issues: result.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`),
    };
}
