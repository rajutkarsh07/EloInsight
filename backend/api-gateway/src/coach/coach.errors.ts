import { HttpException, HttpStatus } from '@nestjs/common';

/**
 * Every failure the coach API can return. Clients branch on `error` (the
 * code), never on the message. Messages are fixed strings: they never echo
 * provider text, model output or user input.
 */
export const COACH_ERROR_CODES = {
    invalid_request: HttpStatus.BAD_REQUEST,
    game_not_found: HttpStatus.NOT_FOUND,
    move_not_explainable: HttpStatus.NOT_FOUND,
    not_analysed: HttpStatus.CONFLICT,
    analysis_changed: HttpStatus.CONFLICT,
    analysis_unusable: HttpStatus.UNPROCESSABLE_ENTITY,
    explanation_refused: HttpStatus.UNPROCESSABLE_ENTITY,
    quota_exceeded: HttpStatus.TOO_MANY_REQUESTS,
    explanation_failed: HttpStatus.BAD_GATEWAY,
    coach_unavailable: HttpStatus.SERVICE_UNAVAILABLE,
    budget_exhausted: HttpStatus.SERVICE_UNAVAILABLE,
    provider_busy: HttpStatus.SERVICE_UNAVAILABLE,
    generation_in_progress: HttpStatus.SERVICE_UNAVAILABLE,
    provider_timeout: HttpStatus.GATEWAY_TIMEOUT,
    cancelled: 499,
} as const;
export type CoachErrorCode = keyof typeof COACH_ERROR_CODES;

const MESSAGES: Record<CoachErrorCode, string> = {
    invalid_request: 'Invalid request',
    game_not_found: 'Game not found',
    move_not_explainable: 'This move has no explanation: only key moments of an analysed game can be explained',
    not_analysed: 'Game has not been analysed yet',
    analysis_changed: 'The analysis changed while the explanation was being generated; please try again',
    analysis_unusable: 'The stored analysis for this move cannot be explained; re-analyse the game',
    explanation_refused: 'The AI coach declined to explain this move',
    quota_exceeded: 'Daily explanation limit reached',
    explanation_failed: 'The AI coach could not produce a valid explanation; please try again',
    coach_unavailable: 'The AI coach is not available',
    budget_exhausted: 'The AI coach has reached its daily capacity',
    provider_busy: 'The AI coach is busy; please try again shortly',
    generation_in_progress: 'This explanation is still being generated; please try again shortly',
    provider_timeout: 'The AI coach took too long to respond; please try again',
    cancelled: 'Request cancelled',
};

export class CoachError extends HttpException {
    constructor(
        readonly code: CoachErrorCode,
        readonly extra: { retryAfterSeconds?: number; resetsAt?: Date; detail?: string } = {},
    ) {
        super(
            {
                statusCode: COACH_ERROR_CODES[code],
                error: code,
                message: extra.detail ?? MESSAGES[code],
                ...(extra.retryAfterSeconds !== undefined ? { retryAfterSeconds: extra.retryAfterSeconds } : {}),
                ...(extra.resetsAt ? { resetsAt: extra.resetsAt.toISOString() } : {}),
            },
            COACH_ERROR_CODES[code],
        );
        this.name = 'CoachError';
    }

    get retryAfterSeconds(): number | undefined {
        return this.extra.retryAfterSeconds;
    }
}

export function secondsUntil(ms: number): number {
    return Math.max(1, Math.ceil(ms / 1_000));
}
