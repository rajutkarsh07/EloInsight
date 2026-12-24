import type { CoachMoment, CoachQuota, ExplainResponse, ExplanationKind, ExplanationView } from '../../types/coach';
import type { CoachOverview } from './coachOverview';

export const GAME_ID = '00000000-0000-4000-8000-0000000000aa';

export const QUOTA: CoachQuota = { used: 2, limit: 30, remaining: 28, resetsAt: '2026-12-25T00:00:00.000Z' };

export const explanation = (kind: ExplanationKind = 'standard', overrides: Partial<ExplanationView['content']> = {}): ExplanationView => ({
    kind,
    createdAt: '2026-12-24T12:00:00.000Z',
    content: {
        summary: 'Pushing the g-pawn a second time opened the diagonal to the white king.',
        whatWasMissed: 'Black answers with Qh4, and that is checkmate.',
        whyBestIsBetter: 'Playing e4 develops and keeps the king safe.',
        concept: 'king_safety',
        lesson: 'Before moving pawns in front of your king, check which diagonals open.',
        referencedMoves: ['g4', 'Qh4', 'e4'],
        ...overrides,
    },
});

export const moment = (overrides: Partial<CoachMoment> = {}): CoachMoment => ({
    moveIndex: 3,
    moveNumber: 2,
    side: 'white',
    classification: 'blunder',
    playedSan: 'g4',
    explainable: true,
    explanations: [],
    ...overrides,
});

export const response = (status: ExplainResponse['status'], kind: ExplanationKind = 'standard'): ExplainResponse => ({
    status,
    moveIndex: 3,
    explanation: explanation(kind),
    ...(status === 'generated' ? { quota: { ...QUOTA, used: 3, remaining: 27 } } : {}),
});

export const readyOverview = (overrides: Partial<Extract<CoachOverview, { status: 'ready' }>> = {}, moments: CoachMoment[] = [moment()]): CoachOverview => ({
    status: 'ready',
    enabled: true,
    kinds: ['standard', 'simpler', 'deeper', 'concept'],
    moments: new Map(moments.map((m) => [m.moveIndex, m])),
    quota: QUOTA,
    ...overrides,
});
