import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import AiCoachPanel, { type AiCoachPanelProps } from './AiCoachPanel';
import CoachUnavailable from './CoachUnavailable';
import ExplanationCard from './ExplanationCard';
import { CoachApiError } from '../../services/coachService';
import { IDLE, type ExplanationEntry } from '../../lib/coach/explanationState';
import { describeCoachError } from '../../lib/coach/coachText';
import { QUOTA, explanation, moment, readyOverview } from '../../lib/coach/testFixtures';

const FACTS = { played: 'g4', best: 'e4', evaluation: 'M1', centipawnLoss: 1000 };

function panel(overrides: Partial<AiCoachPanelProps> = {}) {
    const props: AiCoachPanelProps = {
        overview: readyOverview(),
        moveIndex: 3,
        kind: 'standard',
        onKindChange: vi.fn(),
        entry: IDLE,
        entryOfKind: () => IDLE,
        onExplain: vi.fn(),
        onRetry: vi.fn(),
        onCancel: vi.fn(),
        facts: FACTS,
        ...overrides,
    };
    return renderToStaticMarkup(<AiCoachPanel {...props} />);
}

const ready = (source: 'stored' | 'cached' | 'generated', content = {}): ExplanationEntry => ({
    status: 'ready',
    explanation: explanation('standard', content),
    source,
});
const failed = (error: CoachApiError): ExplanationEntry => ({ status: 'error', error });

describe('AiCoachPanel', () => {
    it('is always labelled as AI-generated', () => {
        for (const html of [panel(), panel({ entry: ready('generated') }), panel({ overview: { status: 'loading' } })]) {
            expect(html).toContain('AI Coach');
            expect(html).toContain('AI-generated');
        }
    });

    it('shows a loading state while the coach loads', () => {
        const html = panel({ overview: { status: 'loading' } });
        expect(html).toContain('Loading AI coach');
        expect(html).toContain('role="status"');
    });

    it('offers all four explanation kinds as an accessible radio group', () => {
        const html = panel({ kind: 'deeper', entryOfKind: (k) => (k === 'concept' ? ready('stored') : IDLE) });
        expect(html).toContain('<legend class="sr-only">Explanation style</legend>');
        for (const label of ['Standard', 'Simpler', 'Deeper', 'Concept']) expect(html).toContain(`>${label}`);
        expect(html.match(/type="radio"/g)).toHaveLength(4);
        expect(html).toMatch(/checked="" value="deeper"/);
        expect(html).toContain('(saved)'); // concept already has a stored explanation
    });

    it('idle: offers to explain the move and shows the remaining quota', () => {
        const html = panel({ kind: 'simpler' });
        expect(html).toContain('Explain g4 (simpler)');
        expect(html).toContain('28/30 left today');
    });

    it('loading: announces progress and can be cancelled', () => {
        const html = panel({ entry: { status: 'loading' } });
        expect(html).toContain('Writing an explanation');
        expect(html).toContain('aria-busy="true"');
        expect(html).toContain('aria-label="Cancel explanation"');
        expect(html).not.toContain('Explain g4');
    });

    it('success: renders the explanation with engine facts; saved vs new', () => {
        const generated = panel({ entry: ready('generated') });
        expect(generated).toContain('Pushing the g-pawn');
        expect(generated).toContain('King safety');
        expect(generated).toContain('>New<');
        const cached = panel({ entry: ready('cached') });
        expect(cached).toContain('>Saved<');
        expect(panel({ entry: ready('stored') })).toContain('>Saved<');
    });

    it.each([
        ['provider_timeout', 'Took too long', 'Try again'],
        ['explanation_failed', 'No explanation produced', 'Try again'],
        ['provider_busy', 'AI coach is busy', 'Try again'],
        ['network', 'Connection problem', 'Try again'],
        ['analysis_changed', 'Analysis changed', 'Reload page'],
        ['analysis_unusable', 'Re-analysis needed', 'Go to games'],
    ] as const)('error %s: explains it and offers %s', (code, title, action) => {
        const html = panel({ entry: failed(new CoachApiError(code)), onReload: vi.fn(), onReanalyse: vi.fn() });
        expect(html).toContain(title);
        expect(html).toContain(action);
    });

    it.each([
        ['quota_exceeded', 'Daily limit reached'],
        ['budget_exhausted', 'AI coach at capacity'],
        ['explanation_refused', 'Explanation not available'],
        ['coach_unavailable', 'AI coach unavailable'],
    ] as const)('error %s: explains it without a retry button', (code, title) => {
        const html = panel({ entry: failed(new CoachApiError(code, { resetsAt: QUOTA.resetsAt })) });
        expect(html).toContain(title);
        expect(html).not.toContain('Try again</button>');
    });

    it('quota exhausted: no explain button, saved explanations still shown', () => {
        const overview = readyOverview({ quota: { ...QUOTA, used: 30, remaining: 0 } });
        const idle = panel({ overview });
        expect(idle).toContain('Daily limit reached');
        expect(idle).not.toContain('Explain g4');
        expect(panel({ overview, entry: ready('stored') })).toContain('Pushing the g-pawn');
    });

    it('disabled coach: says so, hides the quota and the style choice when nothing is saved', () => {
        const overview = readyOverview({ enabled: false });
        const idle = panel({ overview });
        expect(idle).toContain('AI coach is off');
        expect(idle).not.toContain('left today');
        expect(idle).not.toContain('Explain g4');
        expect(idle).not.toContain('type="radio"');
        expect(idle).not.toContain('Saved explanations are still shown');
        // Start position: no misleading "available for key moments" hint.
        const start = panel({ overview, moveIndex: 0 });
        expect(start).toContain('AI coach is off');
        expect(start).not.toContain('key moments (');
        expect(start).not.toContain('Saved explanations are still shown');
    });

    it('disabled coach: saved explanations stay browsable by style', () => {
        const overview = readyOverview({ enabled: false }, [moment({ explanations: [explanation('standard')] })]);
        expect(panel({ overview, entry: ready('stored') })).toContain('Pushing the g-pawn');
        const otherKind = panel({ overview, kind: 'deeper' });
        expect(otherKind).toContain('type="radio"');
        expect(otherKind).toContain('AI coach is off');
        expect(otherKind).toContain('Saved explanations are still shown.');
        expect(panel({ overview, moveIndex: 0 })).toContain('key moments (1)');
    });

    it('game needing (re-)analysis', () => {
        const notAnalysed = panel({ overview: { status: 'error', error: new CoachApiError('not_analysed', { status: 409 }) }, onReanalyse: vi.fn() });
        expect(notAnalysed).toContain('Game not analysed');
        expect(notAnalysed).toContain('Go to games');

        const unusable = panel({ overview: readyOverview({}, [moment({ explainable: false, reason: 'analysis_unusable' })]), onReanalyse: vi.fn() });
        expect(unusable).toContain('Re-analysis needed');
        expect(unusable).not.toContain('type="radio"');
    });

    it('a move that is not a key moment gets a hint, not a button', () => {
        const html = panel({ moveIndex: 4 });
        expect(html).toContain("key moments (1)");
        expect(html).not.toContain('Explain g4');
        expect(panel({ moveIndex: 0, overview: readyOverview({}, []) })).toContain('no key moments to explain');
    });

    it('renders nothing for a game the user cannot see, or when the API has no coach', () => {
        expect(panel({ overview: { status: 'error', error: new CoachApiError('game_not_found', { status: 404 }) } })).toBe('');
        expect(panel({ overview: { status: 'error', error: new CoachApiError('unknown', { status: 404 }) } })).toBe('');
        expect(panel({ overview: { status: 'error', error: new CoachApiError('unknown', { status: 500 }) } })).toContain('Something went wrong');
    });
});

describe('ExplanationCard', () => {
    it('shows played move, best move and evaluation from the engine, not from the model', () => {
        // The model text mentions other moves and numbers; the facts row must come from `facts`.
        const html = renderToStaticMarkup(
            <ExplanationCard explanation={explanation('standard', { summary: 'Maybe Nf3 was +5 better.' })} source="generated" facts={FACTS} />,
        );
        expect(html).toContain('Stockfish');
        expect(html).toMatch(/Played<\/dt><dd[^>]*>g4</);
        expect(html).toMatch(/Best<\/dt><dd[^>]*>e4</);
        expect(html).toMatch(/Eval<\/dt><dd[^>]*>M1</);
        expect(html).toContain('-1000');
        expect(html).toContain('AI-generated from the Stockfish analysis');
    });

    it('renders model output as plain text, never HTML', () => {
        const html = renderToStaticMarkup(
            <ExplanationCard
                explanation={explanation('standard', { summary: '<img src=x onerror=alert(1)>', lesson: '<script>alert(1)</script>' })}
                source="cached"
                facts={null}
            />,
        );
        expect(html).not.toContain('<img');
        expect(html).not.toContain('<script>');
        expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
        expect(html).toContain('&lt;script&gt;');
    });

    it('omits empty sections and humanises unknown concepts', () => {
        const html = renderToStaticMarkup(
            <ExplanationCard explanation={explanation('standard', { whatWasMissed: '', concept: 'future_idea' })} source="stored" facts={FACTS} />,
        );
        expect(html).not.toContain('What was missed');
        expect(html).toContain('Why the best move is better');
        expect(html).toContain('Future idea');
    });
});

describe('CoachUnavailable', () => {
    it('uses alert for warnings and status for notices', () => {
        expect(renderToStaticMarkup(<CoachUnavailable problem={describeCoachError(new CoachApiError('provider_timeout'))} />)).toContain('role="alert"');
        expect(renderToStaticMarkup(<CoachUnavailable problem={describeCoachError(new CoachApiError('coach_unavailable'))} />)).toContain('role="status"');
    });

    it('shows the action button only with a handler', () => {
        const problem = describeCoachError(new CoachApiError('provider_timeout'));
        expect(renderToStaticMarkup(<CoachUnavailable problem={problem} />)).not.toContain('<button');
        expect(renderToStaticMarkup(<CoachUnavailable problem={problem} onAction={vi.fn()} />)).toContain('Try again');
    });
});
