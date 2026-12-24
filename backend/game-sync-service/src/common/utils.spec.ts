import { GameResult, TimeClass } from './types';
import {
    extractGameId,
    getArchiveUrlsInRange,
    getSyncDateRange,
    lichessSpeedToTimeClass,
    lichessSpeedToTimeControl,
    parseChessComResult,
    parseEcoFromPgn,
    parseLichessResult,
    parseTerminationFromPgn,
    parseTimeClass,
    parseTimeControlFromPgn,
} from './utils';

// parseEcoFromPgn logs every detection via console.log; keep test output readable.
beforeAll(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterAll(() => {
    jest.restoreAllMocks();
});

describe('parseTimeClass', () => {
    it.each([
        // [timeControl, expected]  — estimated time = initial + 40 * increment
        ['', TimeClass.RAPID],
        ['1/86400', TimeClass.DAILY], // Chess.com daily: 1 move per day
        ['1/259200', TimeClass.DAILY],
        ['3 days', TimeClass.DAILY],
        ['15', TimeClass.ULTRABULLET],
        ['29', TimeClass.ULTRABULLET],
        ['30', TimeClass.BULLET],
        ['60', TimeClass.BULLET],
        ['120+1', TimeClass.BULLET], // 160
        ['179', TimeClass.BULLET],
        ['180', TimeClass.BLITZ],
        ['180+2', TimeClass.BLITZ], // 260
        ['300+5', TimeClass.BLITZ], // 500
        ['599', TimeClass.BLITZ],
        ['600', TimeClass.RAPID],
        ['60+15', TimeClass.RAPID], // 660 — increment dominates
        ['900+10', TimeClass.RAPID], // 1300
        ['1799', TimeClass.RAPID],
        ['1800', TimeClass.CLASSICAL],
        ['2700+30', TimeClass.CLASSICAL],
    ])('classifies %p as %s', (timeControl, expected) => {
        expect(parseTimeClass(timeControl, 'chess.com')).toBe(expected);
    });
});

describe('parseChessComResult', () => {
    it.each([
        ['win', 'checkmated', GameResult.WHITE_WIN],
        ['win', 'resigned', GameResult.WHITE_WIN],
        ['win', 'timeout', GameResult.WHITE_WIN],
        ['win', 'abandoned', GameResult.WHITE_WIN],
        ['checkmated', 'win', GameResult.BLACK_WIN],
        ['resigned', 'win', GameResult.BLACK_WIN],
        ['timeout', 'win', GameResult.BLACK_WIN],
        ['agreed', 'agreed', GameResult.DRAW],
        ['stalemate', 'stalemate', GameResult.DRAW],
        ['repetition', 'repetition', GameResult.DRAW],
        ['insufficient', 'insufficient', GameResult.DRAW],
        ['50move', '50move', GameResult.DRAW],
        ['timevsinsufficient', 'timeout', GameResult.DRAW],
        // No explicit "win" side: infer from the loser's result
        ['resigned', 'lose', GameResult.BLACK_WIN],
        ['lose', 'checkmated', GameResult.WHITE_WIN],
    ])('white=%s black=%s -> %s', (white, black, expected) => {
        expect(parseChessComResult(white, black)).toBe(expected);
    });
});

describe('parseLichessResult', () => {
    it.each([
        ['mate', 'white', GameResult.WHITE_WIN],
        ['resign', 'black', GameResult.BLACK_WIN],
        ['outoftime', 'white', GameResult.WHITE_WIN],
        ['timeout', 'black', GameResult.BLACK_WIN],
        ['draw', undefined, GameResult.DRAW],
        ['stalemate', undefined, GameResult.DRAW],
        ['outoftime', undefined, GameResult.DRAW], // flag vs insufficient material
        ['timeout', undefined, GameResult.DRAW],
        ['MATE', 'white', GameResult.WHITE_WIN],
    ])('status=%s winner=%s -> %s', (status, winner, expected) => {
        expect(parseLichessResult(status, winner)).toBe(expected);
    });
});

describe('extractGameId', () => {
    it.each([
        ['https://www.chess.com/game/live/98765432101', 'chess.com', '98765432101'],
        ['https://www.chess.com/game/daily/612345678', 'chess.com', '612345678'],
        ['https://www.chess.com/analysis/game/xyz', 'chess.com', 'https://www.chess.com/analysis/game/xyz'],
        ['https://lichess.org/q7ZvsdUF', 'lichess', 'q7ZvsdUF'],
        ['not-a-url', 'lichess', 'not-a-url'],
    ] as const)('%s (%s) -> %s', (url, platform, expected) => {
        expect(extractGameId(url, platform)).toBe(expected);
    });
});

describe('parseEcoFromPgn', () => {
    it('reads explicit ECO and Opening tags (Lichess style)', () => {
        const pgn = '[Event "Rated blitz game"]\n[ECO "C00"]\n[Opening "French Defense: Normal Variation"]\n\n1. e4 e6 2. d4 d5 1-0';
        expect(parseEcoFromPgn(pgn)).toEqual({ eco: 'C00', name: 'French Defense: Normal Variation' });
    });

    it.each([
        [
            'https://www.chess.com/openings/Sicilian-Defense-Taimanov-Variation-5.Nc3',
            'Sicilian Defense Taimanov Variation',
        ],
        ['https://www.chess.com/openings/Sicilian-Defense-Open-2...Nc6-3.d4', 'Sicilian Defense Open'],
        ['https://www.chess.com/openings/Kings-Pawn-Opening-1...e5', 'Kings Pawn Opening'],
        ['https://www.chess.com/openings/Queens-Gambit-Declined', 'Queens Gambit Declined'],
    ])('derives the opening name from Chess.com ECOUrl %s', (ecoUrl, expectedName) => {
        const pgn = `[Event "Live Chess"]\n[ECO "B45"]\n[ECOUrl "${ecoUrl}"]\n\n1. e4 c5 *`;
        expect(parseEcoFromPgn(pgn)).toEqual({ eco: 'B45', name: expectedName });
    });

    // BUG (see report): castling in the URL slug ("4.O-O") leaves a stray " O" in the name.
    it.todo('strips castling moves like "4.O-O" from ECOUrl-derived opening names');

    it('prefers an explicit Opening tag over ECOUrl', () => {
        const pgn =
            '[ECO "B45"]\n[Opening "Sicilian Defense: Taimanov"]\n[ECOUrl "https://www.chess.com/openings/Something-Else"]\n';
        expect(parseEcoFromPgn(pgn).name).toBe('Sicilian Defense: Taimanov');
    });

    it.each([
        ['1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 *', 'C70', 'Ruy Lopez: Morphy Defense'],
        ['1. e4 c5 2. Nf3 d6 *', 'B50', 'Sicilian Defense'],
        ['1. d4 Nf6 2. c4 e6 3. Nc3 Bb4 *', 'E20', 'Nimzo-Indian Defense'],
        ['1. g4 d5 *', 'A00', 'Grob Opening'],
    ])('falls back to move-sequence detection for untagged PGN %p', (pgn, eco, name) => {
        expect(parseEcoFromPgn(pgn)).toEqual({ eco, name });
    });

    it('returns nothing for an empty PGN', () => {
        expect(parseEcoFromPgn('')).toEqual({ eco: undefined, name: undefined });
    });
});

describe('PGN tag helpers', () => {
    const pgn = '[Event "Live Chess"]\n[TimeControl "180+2"]\n[Termination "Hikaru won by resignation"]\n\n1. e4 1-0';

    it('parseTerminationFromPgn reads the Termination tag', () => {
        expect(parseTerminationFromPgn(pgn)).toBe('Hikaru won by resignation');
        expect(parseTerminationFromPgn('1. e4 *')).toBeUndefined();
    });

    it('parseTimeControlFromPgn reads the TimeControl tag', () => {
        expect(parseTimeControlFromPgn(pgn)).toBe('180+2');
        expect(parseTimeControlFromPgn('[TimeControl "-"]')).toBe('-');
        expect(parseTimeControlFromPgn('1. e4 *')).toBeUndefined();
    });
});

describe('Lichess speed mapping', () => {
    it.each([
        ['ultraBullet', '0.5+0', TimeClass.ULTRABULLET],
        ['bullet', '1+0', TimeClass.BULLET],
        ['blitz', '3+0', TimeClass.BLITZ],
        ['rapid', '10+0', TimeClass.RAPID],
        ['classical', '30+0', TimeClass.CLASSICAL],
        ['correspondence', '-', TimeClass.DAILY],
        ['someNewSpeed', '-', TimeClass.RAPID],
    ])('%s -> timeControl %s, timeClass %s', (speed, timeControl, timeClass) => {
        expect(lichessSpeedToTimeControl(speed)).toBe(timeControl);
        expect(lichessSpeedToTimeClass(speed)).toBe(timeClass);
    });
});

describe('getSyncDateRange', () => {
    beforeEach(() => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date('2026-06-15T12:00:00Z'));
    });
    afterEach(() => jest.useRealTimers());

    it('starts one day before the last sync to catch late-finishing games', () => {
        const { since, until } = getSyncDateRange(new Date('2026-06-10T08:00:00Z'), 6);
        expect(since.toISOString()).toBe('2026-06-09T08:00:00.000Z');
        expect(until.toISOString()).toBe('2026-06-15T12:00:00.000Z');
    });

    it('does not mutate the lastSyncAt argument', () => {
        const last = new Date('2026-06-10T08:00:00Z');
        getSyncDateRange(last);
        expect(last.toISOString()).toBe('2026-06-10T08:00:00.000Z');
    });

    it('looks back the default number of months on first sync', () => {
        const expected = new Date();
        expected.setMonth(expected.getMonth() - 3);
        expect(getSyncDateRange(undefined, 3).since.getTime()).toBe(expected.getTime());

        const sixBack = new Date();
        sixBack.setMonth(sixBack.getMonth() - 6);
        expect(getSyncDateRange().since.getTime()).toBe(sixBack.getTime());
    });
});

describe('getArchiveUrlsInRange', () => {
    const base = 'https://api.chess.com/pub/player/hikaru/games';
    const archives = [
        `${base}/2025/12`,
        `${base}/2026/01`,
        `${base}/2026/02`,
        `${base}/2026/03`,
        `${base}/2026/04`,
        'https://api.chess.com/pub/player/hikaru/games/bogus',
    ];

    it('keeps only monthly archives overlapping [since, until]', () => {
        // Mid-month boundaries keep this independent of the host timezone.
        const since = new Date(2026, 0, 15);
        const until = new Date(2026, 2, 10);
        expect(getArchiveUrlsInRange(archives, since, until)).toEqual([
            `${base}/2026/01`,
            `${base}/2026/02`,
            `${base}/2026/03`,
        ]);
    });

    it('ignores URLs that are not YYYY/MM archives', () => {
        expect(getArchiveUrlsInRange([`${base}/bogus`, `${base}/2026`], new Date(2000, 0, 1), new Date())).toEqual([]);
    });

    it('returns nothing for an empty archive list', () => {
        expect(getArchiveUrlsInRange([], new Date(2026, 0, 1), new Date(2026, 5, 1))).toEqual([]);
    });

    // BUG (see report): the month's end is computed as 00:00 on its last day, so a `since`
    // later on that same last day drops the whole month.
    it.todo('includes the month archive when `since` falls during the last day of that month');
});
