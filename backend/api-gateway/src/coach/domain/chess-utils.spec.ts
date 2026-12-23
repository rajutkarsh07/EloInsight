import { Chess } from 'chess.js';
import {
    ChessInputError,
    assertFen,
    materialBalance,
    materialFor,
    normalizeSan,
    playUci,
    samePlacement,
    sideToMove,
    uciLineToSan,
} from './chess-utils';
import { E5, G4, START } from './__fixtures__/contexts';

describe('assertFen', () => {
    it('accepts a valid FEN and returns it canonically', () => {
        expect(assertFen(`  ${START}  `)).toBe(START);
    });

    it.each([
        ['non-string', 42],
        ['empty', ''],
        ['too long', `${START} ${'x'.repeat(200)}`],
        ['malformed', 'not a fen'],
        ['missing king', '8/8/8/8/8/8/8/8 w - - 0 1'],
    ])('rejects %s input', (_label, fen) => {
        expect(() => assertFen(fen)).toThrow(ChessInputError);
    });
});

describe('playUci / uciLineToSan', () => {
    it('plays legal UCI moves and rejects malformed or illegal ones', () => {
        expect(playUci(new Chess(START), 'e2e4')?.san).toBe('e4');
        expect(playUci(new Chess(START), 'e2e5')).toBeNull();
        expect(playUci(new Chess(START), 'Nf3')).toBeNull();
        expect(playUci(new Chess(START), 42)).toBeNull();
    });

    it('converts a line to SAN, stopping at the first bad move and at maxPlies', () => {
        expect(uciLineToSan(START, ['e2e4', 'e7e5', 'g1f3'], 6)).toEqual(['e4', 'e5', 'Nf3']);
        expect(uciLineToSan(START, ['e2e4', 'e2e4', 'g1f3'], 6)).toEqual(['e4']);
        expect(uciLineToSan(START, ['e2e4', '<script>', 'g1f3'], 6)).toEqual(['e4']);
        expect(uciLineToSan(START, ['e2e4', 'e7e5', 'g1f3'], 2)).toEqual(['e4', 'e5']);
        expect(uciLineToSan(START, 'e2e4', 6)).toEqual([]);
    });

    it('handles promotions', () => {
        const fen = '8/P6k/8/8/8/8/8/K7 w - - 0 1';
        expect(uciLineToSan(fen, ['a7a8q'], 1)).toEqual(['a8=Q']);
    });
});

describe('helpers', () => {
    it('normalises SAN annotations', () => {
        expect(normalizeSan('Qh4#')).toBe('Qh4');
        expect(normalizeSan('Nf3+!?')).toBe('Nf3');
        expect(normalizeSan('e4')).toBe('e4');
    });

    it('computes material balance', () => {
        expect(materialBalance(START)).toBe(0);
        expect(materialBalance('4k3/8/8/8/8/8/8/3QK3 w - - 0 1')).toBe(9);
        expect(materialFor('4k3/8/8/8/8/8/8/3QK3 w - - 0 1', 'black')).toBe(-9);
    });

    it('reads side to move and compares placement', () => {
        expect(sideToMove(E5)).toBe('white');
        expect(sideToMove(G4)).toBe('black');
        expect(samePlacement(G4, G4.replace(' b ', ' w '))).toBe(true);
        expect(samePlacement(E5, G4)).toBe(false);
    });
});
