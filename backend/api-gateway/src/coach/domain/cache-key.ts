/**
 * Explanation cache key. Any change to the facts, prompt, schema, provider or
 * model yields a new key, so stale explanations are never served and nothing
 * has to be invalidated by hand.
 */

import { ExplanationKind } from './explanation.schema';
import { stableHash } from './stable-hash';

export interface ExplanationCacheKeyParts {
    /** The stored analysis row the explanation belongs to (PositionAnalysis id). */
    positionAnalysisId: string;
    kind: ExplanationKind;
    promptId: string;
    promptVersion: number;
    schemaVersion: number;
    provider: string;
    model: string;
    factsHash: string;
}

const CACHE_KEY_VERSION = 1;

/** Deterministic key: `coach:expl:v1:<sha256>`. Safe for Redis keys and DB columns. */
export function explanationCacheKey(parts: ExplanationCacheKeyParts): string {
    for (const [name, value] of Object.entries(parts)) {
        if (value === undefined || value === null || value === '') {
            throw new Error(`Cache key part "${name}" is required`);
        }
    }
    return `coach:expl:v${CACHE_KEY_VERSION}:${stableHash(parts)}`;
}
