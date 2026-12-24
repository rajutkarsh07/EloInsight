import { isAxiosError, isCancel } from 'axios';
import { apiClient } from './apiClient';
import {
    COACH_ERROR_CODES,
    type CoachErrorCode,
    type CoachServerErrorCode,
    type CoachStatus,
    type ExplainResponse,
    type ExplanationKind,
    type GameExplanations,
} from '../types/coach';

/**
 * A generation can wait for another request's result and then retry once on
 * the server, so allow well over the backend's lock TTL (45 s by default).
 */
export const EXPLAIN_TIMEOUT_MS = 90_000;

/** A coach API failure, normalised. Branch on `code`, never on `message`. */
export class CoachApiError extends Error {
    readonly code: CoachErrorCode;
    /** HTTP status, or null when no response arrived. */
    readonly status: number | null;
    readonly retryAfterSeconds: number | null;
    readonly resetsAt: string | null;

    constructor(code: CoachErrorCode, opts: { status?: number | null; message?: string; retryAfterSeconds?: number | null; resetsAt?: string | null } = {}) {
        super(opts.message ?? code);
        this.name = 'CoachApiError';
        this.code = code;
        this.status = opts.status ?? null;
        this.retryAfterSeconds = opts.retryAfterSeconds ?? null;
        this.resetsAt = opts.resetsAt ?? null;
    }
}

const SERVER_CODES = new Set<string>(COACH_ERROR_CODES);

function isServerCode(value: unknown): value is CoachServerErrorCode {
    return typeof value === 'string' && SERVER_CODES.has(value);
}

function positiveNumber(value: unknown): number | null {
    const n = typeof value === 'string' ? Number(value) : value;
    return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null;
}

/** Turn anything thrown by axios into a CoachApiError. */
export function toCoachApiError(err: unknown): CoachApiError {
    if (err instanceof CoachApiError) return err;
    if (isCancel(err) || (err instanceof DOMException && err.name === 'AbortError')) {
        return new CoachApiError('cancelled');
    }
    if (isAxiosError(err)) {
        if (err.code === 'ERR_CANCELED') return new CoachApiError('cancelled');
        const res = err.response;
        if (!res) {
            // Client-side timeout or no connection.
            return new CoachApiError(err.code === 'ECONNABORTED' ? 'provider_timeout' : 'network');
        }
        const body = (res.data ?? {}) as Partial<Record<string, unknown>>;
        const code: CoachErrorCode = isServerCode(body.error) ? body.error : 'unknown';
        return new CoachApiError(code, {
            status: res.status,
            message: typeof body.message === 'string' ? body.message : undefined,
            retryAfterSeconds: positiveNumber(body.retryAfterSeconds) ?? positiveNumber(res.headers?.['retry-after']),
            resetsAt: typeof body.resetsAt === 'string' ? body.resetsAt : null,
        });
    }
    return new CoachApiError('unknown');
}

async function call<T>(request: () => Promise<T>): Promise<T> {
    try {
        return await request();
    } catch (err) {
        throw toCoachApiError(err);
    }
}

export const coachService = {
    /** Whether the coach is enabled, and the caller's daily quota. */
    getStatus(signal?: AbortSignal): Promise<CoachStatus> {
        return call(() => apiClient.get<CoachStatus>('/coach/status', { signal }));
    },

    /** Coaching moments of a game with their stored explanations. Never generates or uses quota. */
    getGameExplanations(gameId: string, signal?: AbortSignal): Promise<GameExplanations> {
        return call(() => apiClient.get<GameExplanations>(`/coach/games/${encodeURIComponent(gameId)}/explanations`, { signal }));
    },

    /** The stored explanation if there is one (no quota), otherwise a new one (one generation). */
    explainMove(gameId: string, moveIndex: number, kind: ExplanationKind, signal?: AbortSignal): Promise<ExplainResponse> {
        return call(() =>
            apiClient.post<ExplainResponse>(
                `/coach/games/${encodeURIComponent(gameId)}/moves/${moveIndex}/explanation`,
                { kind },
                { signal, timeout: EXPLAIN_TIMEOUT_MS },
            ),
        );
    },
};

export type CoachServiceApi = typeof coachService;
