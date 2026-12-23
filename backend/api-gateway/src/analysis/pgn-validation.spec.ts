import { BadRequestException } from '@nestjs/common';
import { MAX_PGN_LENGTH, validatePgnForAnalysis } from './pgn-validation';

describe('validatePgnForAnalysis', () => {
    const LICHESS_PGN = '1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 1-0';
    const HEADERED_PGN = [
        '[Event "Live Chess"]',
        '[Site "Chess.com"]',
        '[White "a"]',
        '[Black "b"]',
        '[Result "0-1"]',
        '',
        '1. e4 {[%clk 0:09:58]} 1... e5 2. Qh5 Nc6 3. Bc4 Nf6 4. Qxf7# 1-0',
    ].join('\n');

    it('accepts movetext-only PGN and returns it trimmed', () => {
        expect(validatePgnForAnalysis(`  ${LICHESS_PGN}\n`)).toBe(LICHESS_PGN);
    });

    it('accepts PGN with headers and clock comments', () => {
        expect(validatePgnForAnalysis(HEADERED_PGN)).toBe(HEADERED_PGN);
    });

    it('accepts castling, promotion and check suffixes', () => {
        expect(() => validatePgnForAnalysis('1. O-O-O+ e1=Q#')).not.toThrow();
    });

    it.each([
        ['undefined', undefined],
        ['null', null],
        ['a number', 42],
        ['an empty string', ''],
        ['whitespace', '   \n\t'],
    ])('rejects %s', (_label, value) => {
        expect(() => validatePgnForAnalysis(value)).toThrow(BadRequestException);
    });

    it('rejects PGN over the size limit', () => {
        const big = '1. e4 e5 '.padEnd(MAX_PGN_LENGTH + 1, ' x');
        expect(() => validatePgnForAnalysis(big)).toThrow(/too large/);
    });

    it('rejects binary / control characters', () => {
        expect(() => validatePgnForAnalysis('1. e4\u0000 e5')).toThrow(/control characters/);
    });

    it('rejects headers with no movetext, even if a header looks like a move', () => {
        expect(() => validatePgnForAnalysis('[Site "e4"]\n[Result "*"]\n\n*')).toThrow(
            /does not contain any moves/,
        );
    });

    it('rejects arbitrary prose', () => {
        expect(() => validatePgnForAnalysis('hello world, not a game')).toThrow(
            /does not contain any moves/,
        );
    });
});
