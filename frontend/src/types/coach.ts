// Types for the AI coach. They mirror the API gateway's /coach endpoints
// (backend/api-gateway/src/coach/coach.service.ts and coach.errors.ts).

/** Explanation styles accepted by POST /coach/games/:gameId/moves/:moveIndex/explanation. */
export const EXPLANATION_KINDS = ['standard', 'simpler', 'deeper', 'concept'] as const;
export type ExplanationKind = (typeof EXPLANATION_KINDS)[number];

/**
 * Model-written explanation, validated by the backend against a strict schema.
 * Plain text only: render as text, never as HTML. It contains no numbers;
 * evaluations always come from Stockfish data.
 */
export interface MoveExplanationContent {
    summary: string;
    /** Empty when the move was good. */
    whatWasMissed: string;
    whyBestIsBetter: string;
    /** One of the backend's CHESS_CONCEPTS (e.g. "king_safety"). */
    concept: string;
    lesson: string;
    /** Moves mentioned in the text (SAN), all checked against the engine facts. */
    referencedMoves: string[];
}

export interface ExplanationView {
    kind: ExplanationKind;
    content: MoveExplanationContent;
    createdAt: string;
}

export interface CoachQuota {
    used: number;
    limit: number;
    remaining: number;
    /** ISO time of the next UTC midnight. */
    resetsAt: string;
}

/** GET /coach/status */
export interface CoachStatus {
    enabled: boolean;
    kinds: ExplanationKind[];
    quota: CoachQuota;
}

export interface CoachMoment {
    /** 1-based index into the analysis moves (same as the viewer's move index). */
    moveIndex: number;
    moveNumber: number;
    side: 'white' | 'black';
    classification: string;
    playedSan: string;
    explainable: boolean;
    reason?: 'analysis_unusable';
    /** Stored explanations for this move, one per kind at most. */
    explanations: ExplanationView[];
}

/** GET /coach/games/:gameId/explanations */
export interface GameExplanations {
    gameId: string;
    enabled: boolean;
    kinds: ExplanationKind[];
    moments: CoachMoment[];
}

/** POST /coach/games/:gameId/moves/:moveIndex/explanation (200) */
export interface ExplainResponse {
    /** `cached`: an existing explanation, no quota used. `generated`: new, one generation used. */
    status: 'cached' | 'generated';
    moveIndex: number;
    explanation: ExplanationView;
    quota?: CoachQuota;
}

/** Error codes the coach API returns in `error`. */
export const COACH_ERROR_CODES = [
    'invalid_request',
    'game_not_found',
    'move_not_explainable',
    'not_analysed',
    'analysis_changed',
    'analysis_unusable',
    'explanation_refused',
    'quota_exceeded',
    'explanation_failed',
    'coach_unavailable',
    'budget_exhausted',
    'provider_busy',
    'generation_in_progress',
    'provider_timeout',
    'cancelled',
] as const;
export type CoachServerErrorCode = (typeof COACH_ERROR_CODES)[number];

/** Server codes plus the client-side ones: no response at all, or an unrecognised error. */
export type CoachErrorCode = CoachServerErrorCode | 'network' | 'unknown';

/** Error body of every coach endpoint. */
export interface CoachErrorBody {
    statusCode: number;
    error: CoachServerErrorCode;
    message: string;
    retryAfterSeconds?: number;
    resetsAt?: string;
}
