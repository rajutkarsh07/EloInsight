import { describe, expect, it } from 'vitest';
import { extractDestinationSquare, findSourceSquare, parseFenToSquares } from './boardSquares';

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const AFTER_E4 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
const AFTER_NF3 = 'rnbqkbnr/pppppppp/8/8/8/5N2/PPPPPPPP/RNBQKB1R b KQkq - 1 1';

describe('extractDestinationSquare', () => {
    it('finds the destination in SAN', () => {
        expect(extractDestinationSquare('e4')).toBe('e4');
        expect(extractDestinationSquare('Nf3')).toBe('f3');
        expect(extractDestinationSquare('Qxd5+')).toBe('d5');
        expect(extractDestinationSquare('exd8=Q#')).toBe('d8');
    });
});

describe('parseFenToSquares', () => {
    it('maps pieces to squares', () => {
        const squares = parseFenToSquares(START);
        expect(squares.e1).toBe('K');
        expect(squares.e8).toBe('k');
        expect(squares.e4).toBeUndefined();
    });
});

describe('findSourceSquare', () => {
    it('finds the square a piece left', () => {
        expect(findSourceSquare(START, AFTER_E4, 'e4', 'e4')).toBe('e2');
        expect(findSourceSquare(START, AFTER_NF3, 'f3', 'Nf3')).toBe('g1');
    });
});
