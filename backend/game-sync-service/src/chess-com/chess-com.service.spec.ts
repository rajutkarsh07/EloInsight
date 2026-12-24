import { Logger } from '@nestjs/common';
import { AxiosError, AxiosHeaders } from 'axios';
import { of, throwError } from 'rxjs';
import { ChessComService } from './chess-com.service';
import { RetryService } from '../common/retry.service';
import { ChessComGame, GameResult, Platform, TimeClass } from '../common/types';

const BASE = 'https://api.chess.com/pub';
const ARCHIVES_URL = `${BASE}/player/hikaru/games/archives`;
const archive = (yyyy: number, mm: number) =>
    `${BASE}/player/hikaru/games/${yyyy}/${String(mm).padStart(2, '0')}`;

const config: any = { get: jest.fn((_key: string, def: unknown) => def) };

function httpError(status: number): AxiosError {
    return new AxiosError(`Request failed with status code ${status}`, 'ERR_BAD_REQUEST', undefined, undefined, {
        status,
        statusText: String(status),
        headers: {},
        config: { headers: new AxiosHeaders() },
        data: {},
    });
}

/** A game object as returned by https://api.chess.com/pub/player/{user}/games/{YYYY}/{MM} */
function chessComGame(overrides: Partial<ChessComGame> = {}): ChessComGame {
    const endTime = Math.floor(new Date('2026-05-20T18:30:00Z').getTime() / 1000);
    return {
        url: 'https://www.chess.com/game/live/108543200011',
        pgn: [
            '[Event "Live Chess"]',
            '[Site "Chess.com"]',
            '[Date "2026.05.20"]',
            '[Round "-"]',
            '[White "Hikaru"]',
            '[Black "MagnusCarlsen"]',
            '[Result "1-0"]',
            '[CurrentPosition "r1bq1rk1/pp2bppp/2n1pn2/3p4/2PP4/2N2N2/PP2BPPP/R2QKB1R w KQ - 0 9"]',
            '[Timezone "UTC"]',
            '[ECO "B45"]',
            '[ECOUrl "https://www.chess.com/openings/Sicilian-Defense-Taimanov-Variation-5.Nc3"]',
            '[UTCDate "2026.05.20"]',
            '[UTCTime "18:25:01"]',
            '[WhiteElo "3312"]',
            '[BlackElo "3290"]',
            '[TimeControl "180+2"]',
            '[Termination "Hikaru won by resignation"]',
            '[StartTime "18:25:01"]',
            '[EndDate "2026.05.20"]',
            '[EndTime "18:30:00"]',
            '[Link "https://www.chess.com/game/live/108543200011"]',
            '',
            '1. e4 {[%clk 0:03:01.9]} 1... c5 {[%clk 0:03:01.5]} 2. Nf3 e6 3. d4 cxd4 4. Nxd4 Nc6 5. Nc3 1-0',
        ].join('\n'),
        time_control: '180+2',
        end_time: endTime,
        rated: true,
        tcn: 'mC0Kgv5Q',
        uuid: '6a2b9c1e-0000-11ef-8c3b-6cfe544c0428',
        initial_setup: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
        fen: 'r1bqkbnr/pp1p1ppp/2n1p3/8/3NP3/2N5/PPP2PPP/R1BQKB1R b KQkq - 1 5',
        time_class: 'blitz',
        rules: 'chess',
        white: { rating: 3312, result: 'win', '@id': 'https://api.chess.com/pub/player/hikaru', username: 'Hikaru' },
        black: {
            rating: 3290,
            result: 'resigned',
            '@id': 'https://api.chess.com/pub/player/magnuscarlsen',
            username: 'MagnusCarlsen',
        },
        ...overrides,
    };
}

describe('ChessComService', () => {
    let http: { get: jest.Mock };
    let rateLimiter: { schedule: jest.Mock };
    let service: ChessComService;
    let routes: Record<string, () => any>;

    beforeAll(() => {
        Logger.overrideLogger(false);
        jest.spyOn(console, 'log').mockImplementation(() => undefined); // parseEcoFromPgn logging
    });
    afterAll(() => jest.restoreAllMocks());

    beforeEach(() => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date('2026-06-15T12:00:00Z'));
        routes = {};
        http = {
            get: jest.fn((url: string) => {
                const route = routes[url];
                if (!route) return throwError(() => httpError(404));
                return route();
            }),
        };
        rateLimiter = { schedule: jest.fn((_platform: string, fn: () => Promise<unknown>) => fn()) };
        service = new ChessComService(http as any, config, rateLimiter as any, new RetryService(config));
    });
    afterEach(() => jest.useRealTimers());

    const serve = (url: string, data: unknown) => {
        routes[url] = () => of({ data });
    };

    async function run<T>(promise: Promise<T>): Promise<T> {
        const settled = promise.then(
            (v) => ({ v }),
            (e) => ({ e }),
        );
        await jest.runAllTimersAsync();
        const r: any = await settled;
        if ('e' in r) throw r.e;
        return r.v;
    }

    describe('fetchGamesSince', () => {
        it('parses a real-shaped monthly archive game into the internal format', async () => {
            serve(ARCHIVES_URL, { archives: [archive(2026, 5)] });
            serve(archive(2026, 5), { games: [chessComGame()] });

            const games = await run(service.fetchGamesSince('Hikaru', new Date('2026-05-01T00:00:00Z')));

            expect(games).toEqual([
                {
                    externalId: '108543200011',
                    platform: Platform.CHESS_COM,
                    pgn: chessComGame().pgn,
                    whitePlayer: 'Hikaru',
                    blackPlayer: 'MagnusCarlsen',
                    whiteRating: 3312,
                    blackRating: 3290,
                    result: GameResult.WHITE_WIN,
                    termination: 'Hikaru won by resignation',
                    timeControl: '180+2',
                    timeClass: TimeClass.BLITZ,
                    openingEco: 'B45',
                    openingName: 'Sicilian Defense Taimanov Variation',
                    playedAt: new Date('2026-05-20T18:30:00Z'),
                    eventName: 'Rated Game',
                    site: 'Chess.com',
                },
            ]);
            // Username is lower-cased in the URL and the User-Agent header is sent.
            expect(http.get).toHaveBeenCalledWith(ARCHIVES_URL, {
                headers: { 'User-Agent': expect.stringContaining('EloInsight') },
            });
            expect(rateLimiter.schedule).toHaveBeenCalledWith('chess.com', expect.any(Function));
        });

        it.each([
            ['black wins on time', { result: 'timeout' }, { result: 'win' }, GameResult.BLACK_WIN],
            ['draw by repetition', { result: 'repetition' }, { result: 'repetition' }, GameResult.DRAW],
            ['draw by agreement', { result: 'agreed' }, { result: 'agreed' }, GameResult.DRAW],
        ])('maps %s', async (_label, white, black, expected) => {
            const base = chessComGame();
            serve(ARCHIVES_URL, { archives: [archive(2026, 5)] });
            serve(archive(2026, 5), {
                games: [chessComGame({ white: { ...base.white, ...white }, black: { ...base.black, ...black } })],
            });
            const [game] = await run(service.fetchGamesSince('hikaru', new Date('2026-05-01T00:00:00Z')));
            expect(game.result).toBe(expected);
        });

        it('classifies daily and bullet games and casual games', async () => {
            serve(ARCHIVES_URL, { archives: [archive(2026, 5)] });
            serve(archive(2026, 5), {
                games: [
                    chessComGame({
                        url: 'https://www.chess.com/game/daily/612345678',
                        time_control: '1/259200',
                        time_class: 'daily',
                        rated: false,
                    }),
                    chessComGame({ url: 'https://www.chess.com/game/live/2', time_control: '60', time_class: 'bullet' }),
                ],
            });

            const games = await run(service.fetchGamesSince('hikaru', new Date('2026-05-01T00:00:00Z')));

            expect(games.map((g) => [g.externalId, g.timeClass, g.eventName])).toEqual([
                ['612345678', TimeClass.DAILY, 'Casual Game'],
                ['2', TimeClass.BULLET, 'Rated Game'],
            ]);
        });

        it('only fetches archives in range and drops games before `since` and variants', async () => {
            serve(ARCHIVES_URL, {
                archives: [archive(2025, 12), archive(2026, 4), archive(2026, 5), archive(2026, 6)],
            });
            const at = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);
            serve(archive(2026, 4), {
                games: [
                    chessComGame({ url: 'https://www.chess.com/game/live/1', end_time: at('2026-04-02T10:00:00Z') }),
                    chessComGame({ url: 'https://www.chess.com/game/live/2', end_time: at('2026-04-20T10:00:00Z') }),
                ],
            });
            serve(archive(2026, 5), {
                games: [
                    chessComGame({
                        url: 'https://www.chess.com/game/live/3',
                        rules: 'chess960',
                        end_time: at('2026-05-03T10:00:00Z'),
                    }),
                    chessComGame({ url: 'https://www.chess.com/game/live/4', end_time: at('2026-05-04T10:00:00Z') }),
                ],
            });
            serve(archive(2026, 6), { games: [] });

            const progress: Array<[number, number]> = [];
            const games = await run(
                service.fetchGamesSince('hikaru', new Date('2026-04-10T00:00:00Z'), (done, total) =>
                    progress.push([done, total]),
                ),
            );

            expect(games.map((g) => g.externalId)).toEqual(['2', '4']);
            const fetched = http.get.mock.calls.map((c) => c[0]);
            expect(fetched).not.toContain(archive(2025, 12));
            expect(progress).toEqual([
                [1, 3],
                [2, 3],
                [3, 3],
            ]);
        });

        it('returns [] without fetching months when the player has no archives', async () => {
            serve(ARCHIVES_URL, { archives: [] });
            await expect(run(service.fetchGamesSince('hikaru', new Date('2026-01-01')))).resolves.toEqual([]);
            expect(http.get).toHaveBeenCalledTimes(1);
        });

        it('treats a missing archives / games field as empty', async () => {
            serve(ARCHIVES_URL, {});
            await expect(run(service.fetchGamesSince('hikaru', new Date('2026-01-01')))).resolves.toEqual([]);

            serve(ARCHIVES_URL, { archives: [archive(2026, 5)] });
            serve(archive(2026, 5), {});
            await expect(run(service.fetchGamesSince('hikaru', new Date('2026-05-01')))).resolves.toEqual([]);
        });

        it('skips a malformed game but keeps the rest of the archive', async () => {
            serve(ARCHIVES_URL, { archives: [archive(2026, 5)] });
            const broken = chessComGame({ url: 'https://www.chess.com/game/live/9' }) as any;
            delete broken.white;
            serve(archive(2026, 5), { games: [broken, chessComGame()] });

            const games = await run(service.fetchGamesSince('hikaru', new Date('2026-05-01T00:00:00Z')));
            expect(games.map((g) => g.externalId)).toEqual(['108543200011']);
        });

        it('recovers from a 429 on a monthly archive via RetryService backoff', async () => {
            serve(ARCHIVES_URL, { archives: [archive(2026, 5)] });
            let calls = 0;
            routes[archive(2026, 5)] = () =>
                ++calls === 1 ? throwError(() => httpError(429)) : of({ data: { games: [chessComGame()] } });

            const games = await run(service.fetchGamesSince('hikaru', new Date('2026-05-01T00:00:00Z')));

            expect(games).toHaveLength(1);
            expect(calls).toBe(2);
        });

        it('continues with other months when one archive keeps failing', async () => {
            serve(ARCHIVES_URL, { archives: [archive(2026, 5), archive(2026, 6)] });
            let mayCalls = 0;
            routes[archive(2026, 5)] = () => {
                mayCalls++;
                return throwError(() => httpError(503));
            };
            const juneEnd = Math.floor(new Date('2026-06-10T10:00:00Z').getTime() / 1000);
            serve(archive(2026, 6), {
                games: [chessComGame({ url: 'https://www.chess.com/game/live/77', end_time: juneEnd })],
            });

            const games = await run(service.fetchGamesSince('hikaru', new Date('2026-05-01T00:00:00Z')));

            expect(games.map((g) => g.externalId)).toEqual(['77']);
            expect(mayCalls).toBe(4); // initial attempt + 3 retries
        });

        it('propagates a failure to list archives (e.g. unknown user 404) without retrying', async () => {
            await expect(run(service.fetchGamesSince('ghost', new Date('2026-01-01')))).rejects.toThrow(
                'Request failed with status code 404',
            );
            expect(http.get).toHaveBeenCalledTimes(1);
        });
    });

    describe('profile lookups', () => {
        it('getProfile returns the profile payload', async () => {
            const profile = { '@id': `${BASE}/player/hikaru`, username: 'hikaru', player_id: 15448422, status: 'premium' };
            serve(`${BASE}/player/hikaru`, profile);
            await expect(run(service.getProfile('Hikaru'))).resolves.toEqual(profile);
        });

        it('userExists is true for a known user and false on 404', async () => {
            serve(`${BASE}/player/hikaru`, { username: 'hikaru' });
            await expect(run(service.userExists('hikaru'))).resolves.toBe(true);
            await expect(run(service.userExists('no-such-user'))).resolves.toBe(false);
        });
    });
});
