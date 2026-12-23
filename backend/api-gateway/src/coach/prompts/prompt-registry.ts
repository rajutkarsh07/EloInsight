/**
 * Versioned prompt templates. A template is code, and its content hash is
 * pinned by a test: changing a prompt without bumping its version fails CI.
 * The (id, version) pair is part of the explanation cache key.
 */

import { ExplanationKind } from '../domain/explanation.schema';
import { MoveFacts } from '../domain/move-facts';
import { sha256Hex, stableStringify } from '../domain/stable-hash';
import { MOVE_EXPLANATION_V1 } from './move-explanation.v1';

export interface PromptTemplate {
    id: string;
    version: number;
    /** System prompt; identical for every request with this template (cache-friendly). */
    system: string;
    /** User-message template with {{instruction}} and {{facts}} placeholders. */
    userTemplate: string;
    /** Per-kind instruction inserted into the user message. */
    kinds: Record<ExplanationKind, string>;
}

export interface RenderedPrompt {
    promptId: string;
    promptVersion: number;
    promptHash: string;
    system: string;
    user: string;
}

const TEMPLATES: PromptTemplate[] = [MOVE_EXPLANATION_V1];

export const MOVE_EXPLANATION_PROMPT_ID = 'move-explanation';

export function getPrompt(id: string, version?: number): PromptTemplate {
    const matches = TEMPLATES.filter((t) => t.id === id);
    if (matches.length === 0) throw new Error(`Unknown prompt: ${id}`);
    if (version === undefined) return matches.reduce((a, b) => (b.version > a.version ? b : a));
    const found = matches.find((t) => t.version === version);
    if (!found) throw new Error(`Unknown prompt version: ${id}@${version}`);
    return found;
}

export function listPrompts(): Array<{ id: string; version: number; hash: string }> {
    return TEMPLATES.map((t) => ({ id: t.id, version: t.version, hash: promptHash(t) }));
}

/** Content hash of everything that shapes the request text. */
export function promptHash(template: PromptTemplate): string {
    return sha256Hex(stableStringify({
        id: template.id,
        version: template.version,
        system: template.system,
        userTemplate: template.userTemplate,
        kinds: template.kinds,
    }));
}

/** Render a move-explanation request. Facts are serialised deterministically. */
export function renderMoveExplanation(facts: MoveFacts, kind: ExplanationKind, version?: number): RenderedPrompt {
    const template = getPrompt(MOVE_EXPLANATION_PROMPT_ID, version);
    const instruction = template.kinds[kind];
    if (!instruction) throw new Error(`Unknown explanation kind: ${kind}`);
    const user = template.userTemplate
        .replace('{{instruction}}', () => instruction)
        .replace('{{facts}}', () => stableStringify(facts));
    return {
        promptId: template.id,
        promptVersion: template.version,
        promptHash: promptHash(template),
        system: template.system,
        user,
    };
}
