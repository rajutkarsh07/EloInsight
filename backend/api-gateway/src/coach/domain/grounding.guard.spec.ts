import { checkGrounding, describeViolations } from './grounding.guard';
import { MoveExplanation } from './explanation.schema';

const facts = {
    allowedMoves: ['Bc4', 'Ng5', 'Qxg5', 'd4', 'e4', 'Nf6', 'O-O', 'exd5', 'e8=Q'],
    allowedMateDistances: [2],
};

const explanation = (patch: Partial<MoveExplanation> = {}): MoveExplanation => ({
    summary: 'Ng5 leaves the knight on g5 undefended.',
    whatWasMissed: 'The queen on d8 attacks g5, so Qxg5 wins a piece.',
    whyBestIsBetter: 'Bc4 develops a piece and keeps everything protected.',
    concept: 'hanging_piece',
    lesson: 'Before moving a piece, check whether its new square is protected.',
    referencedMoves: ['Ng5', 'Qxg5', 'Bc4'],
    ...patch,
});

const violationsOf = (e: MoveExplanation) => {
    const r = checkGrounding(e, facts);
    return r.status === 'grounded' ? [] : r.violations;
};

describe('checkGrounding', () => {
    it('accepts an explanation that only uses engine moves and words', () => {
        expect(checkGrounding(explanation(), facts)).toEqual({ status: 'grounded' });
    });

    it('accepts squares, pawn pushes, castling, check marks and allowed mate distances', () => {
        expect(checkGrounding(explanation({
            summary: 'The pawn on e4 is fine; O-O and Nf6+ were the key ideas, and exd5 opens lines.',
            lesson: 'Watch for mate in two, and promotions like e8=Q.',
            referencedMoves: ['O-O', 'Nf6+', 'exd5', 'e8=Q', 'e4'],
        }), facts)).toEqual({ status: 'grounded' });
    });

    it.each<[string, Partial<MoveExplanation>, string]>([
        ['an invented move in referencedMoves', { referencedMoves: ['Ng5', 'Nxe5'] }, 'unknown_move'],
        ['an invented piece move in the text', { summary: 'Better was Nxe5 winning a pawn.' }, 'unknown_move'],
        ['an invented capture by a pawn', { summary: 'After dxe5 you are fine.' }, 'unknown_move'],
        ['invented castling', { summary: 'O-O-O was safer.' }, 'unknown_move'],
        ['coordinate notation', { summary: 'Play f1c4 instead.' }, 'uci_notation'],
        ['a signed score', { summary: 'This drops the evaluation to -2.4.' }, 'stated_evaluation'],
        ['a positive score', { lesson: 'You were +1.5 before this move.' }, 'stated_evaluation'],
        ['a mate score', { summary: 'Stockfish shows M3 here.' }, 'stated_evaluation'],
        ['centipawns', { summary: 'You lose 280 centipawns.' }, 'stated_evaluation'],
        ['a numeric advantage', { summary: 'Black is now 3 pawns ahead.' }, 'stated_evaluation'],
        ['a stated eval', { summary: 'The evaluation is 2 in your favour.' }, 'stated_evaluation'],
        ['an ungrounded mate in digits', { summary: 'There was mate in 3.' }, 'ungrounded_mate'],
        ['an ungrounded mate in words', { summary: 'You missed mate in one.' }, 'ungrounded_mate'],
    ])('rejects %s', (_label, patch, type) => {
        expect(violationsOf(explanation(patch)).map((v) => v.type)).toContain(type);
    });

    it('does not treat ordinary words or numbers as moves or scores', () => {
        expect(checkGrounding(explanation({
            summary: 'Be careful: in 2 moves the knight on g5 falls. Rank 8 and the a-file matter.',
            lesson: 'Count attackers and defenders 1 by 1, and keep a 10-15 minute buffer.',
        }), facts)).toEqual({ status: 'grounded' });
    });

    it('reports each violation once and builds a correction message', () => {
        const r = checkGrounding(explanation({ summary: 'Nxe5 Nxe5 and -2.4', referencedMoves: ['Nxe5'] }), facts);
        expect(r.status).toBe('ungrounded');
        if (r.status !== 'ungrounded') return;
        expect(r.violations.filter((v) => v.detail === 'Nxe5' && v.field === 'summary')).toHaveLength(1);
        const message = describeViolations(r.violations);
        expect(message).toContain('"Nxe5" in summary is not one of the moves in the facts');
        expect(message).toContain('states an evaluation');
    });
});
