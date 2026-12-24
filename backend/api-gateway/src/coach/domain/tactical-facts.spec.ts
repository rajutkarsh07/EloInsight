import { computeTacticalFacts, hangingPieces } from './tactical-facts';
import { BEFORE_NG5, E5, G4 } from './__fixtures__/contexts';

describe('computeTacticalFacts', () => {
    it("finds the mate that refutes 2. g4 in fool's mate", () => {
        const facts = computeTacticalFacts({
            fenBefore: E5, mover: 'white', playedUci: 'g2g4', bestUci: 'e2e4',
            playedLine: ['d8h4'], bestLine: ['e2e4', 'b8c6'],
        })!;
        expect(facts.played).toMatchObject({ san: 'g4', piece: 'pawn', captured: null, isCheck: false });
        expect(facts.best).toMatchObject({ san: 'e4', piece: 'pawn' });
        expect(facts.refutation).toMatchObject({ san: 'Qh4#', piece: 'queen', isCheck: true, isCheckmate: true });
        expect(facts.playedEndsGame).toBeNull();
        expect(facts.materialChange).toEqual({ playedLine: 0, bestLine: 0 });
    });

    it('reports a hanging piece and the material it loses', () => {
        const facts = computeTacticalFacts({
            fenBefore: BEFORE_NG5, mover: 'white', playedUci: 'f3g5', bestUci: 'f1c4',
            playedLine: ['d8g5', 'd2d4'], bestLine: ['f1c4', 'g8f6'],
        })!;
        expect(facts.hangingAfterPlayed).toEqual([{ square: 'g5', piece: 'knight', attackers: 1 }]);
        expect(facts.refutation).toMatchObject({ san: 'Qxg5', captured: 'knight' });
        expect(facts.materialChange).toEqual({ playedLine: -3, bestLine: 0 });
    });

    it('marks a move that delivers checkmate and skips the rest', () => {
        const facts = computeTacticalFacts({
            fenBefore: G4, mover: 'black', playedUci: 'd8h4', bestUci: 'd8h4', playedLine: [], bestLine: [],
        })!;
        expect(facts.playedEndsGame).toBe('checkmate');
        expect(facts.played.isCheckmate).toBe(true);
        expect(facts.best).toBeNull(); // same as played
        expect(facts.refutation).toBeNull();
        expect(facts.hangingAfterPlayed).toEqual([]);
    });

    it('detects stalemate, castling, captures and promotion', () => {
        const stalemate = computeTacticalFacts({
            fenBefore: 'k7/8/1Q6/8/8/8/8/7K w - - 0 1', mover: 'white', playedUci: 'b6c7',
            bestUci: null, playedLine: [], bestLine: [],
        })!;
        expect(stalemate.playedEndsGame).toBe('stalemate');

        const castle = computeTacticalFacts({
            fenBefore: 'r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1', mover: 'white', playedUci: 'e1g1',
            bestUci: null, playedLine: [], bestLine: [],
        })!;
        expect(castle.played).toMatchObject({ san: 'O-O', isCastle: true, piece: 'king' });

        const promo = computeTacticalFacts({
            fenBefore: '1r5k/P7/8/8/8/8/8/K7 w - - 0 1', mover: 'white', playedUci: 'a7b8q',
            bestUci: null, playedLine: [], bestLine: [],
        })!;
        expect(promo.played).toMatchObject({ captured: 'rook', promotion: 'queen' });
    });

    it('returns null for an illegal move or the wrong side', () => {
        expect(computeTacticalFacts({ fenBefore: E5, mover: 'white', playedUci: 'e2e5', bestUci: null, playedLine: [], bestLine: [] })).toBeNull();
        expect(computeTacticalFacts({ fenBefore: E5, mover: 'black', playedUci: 'e7e6', bestUci: null, playedLine: [], bestLine: [] })).toBeNull();
    });

    it('stops engine lines at the first illegal move', () => {
        const facts = computeTacticalFacts({
            fenBefore: BEFORE_NG5, mover: 'white', playedUci: 'f3g5', bestUci: 'f1c4',
            playedLine: ['d8g5', 'zzzz', 'a1a8'], bestLine: ['f1c4'],
        })!;
        expect(facts.materialChange.playedLine).toBe(-3);
    });
});

describe('hangingPieces', () => {
    it('ignores defended pieces and the king', () => {
        expect(hangingPieces('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', 'white')).toEqual([]);
    });
});
