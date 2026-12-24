import { describe, expect, it } from 'vitest';
import { averageUserAccuracy } from './averageAccuracy';

const analyzed = (whitePlayer: string, accuracyWhite: number | null, accuracyBlack: number | null) => ({
    whitePlayer,
    analysis: { accuracyWhite, accuracyBlack },
});

describe('averageUserAccuracy', () => {
    it('returns null when no game has analysis (instead of NaN)', () => {
        expect(averageUserAccuracy([], ['me'])).toBeNull();
        expect(averageUserAccuracy([{ whitePlayer: 'me', analysis: null }], ['me'])).toBeNull();
    });

    it("averages the user's side in each game", () => {
        const games = [analyzed('Me', 90, 10), analyzed('rival', 20, 70)];
        expect(averageUserAccuracy(games, ['me'])).toBe(80);
    });

    it('matches any of the linked usernames, case-insensitively', () => {
        const games = [analyzed('ChessComMe', 60, 0), analyzed('rival', 0, 40)];
        expect(averageUserAccuracy(games, [undefined, 'chesscomme', null])).toBe(50);
    });

    it('skips games whose accuracy is missing', () => {
        const games = [analyzed('me', null, 50), analyzed('me', 70, 50)];
        expect(averageUserAccuracy(games, ['me'])).toBe(70);
    });
});
