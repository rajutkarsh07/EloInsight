import { Logger } from '@nestjs/common';
import { AxiosError, AxiosHeaders } from 'axios';
import { of, throwError } from 'rxjs';
import { LichessService } from './lichess.service';
import { RetryService } from '../common/retry.service';
import { GameResult, LichessGame, Platform, TimeClass } from '../common/types';

const BASE = 'https://lichess.org/api';
const config: any = { get: jest.fn((_key: string, def: unknown) => def) };

function httpError(status: number): AxiosError {
    return new AxiosError(`Request failed with status code ${status}`, 'ERR_BAD_REQUEST', undefined, undefined, {
        status,
        statusText: String(status),
        headers: {},
        config: { headers: new AxiosHeaders() },
        data: '',
    });
}

const LICHESS_PGN = [
    '[Event "Rated blitz game"]',
    '[Site "https://lichess.org/q7ZvsdUF"]',
    '[Date "2026.05.20"]',
    '[White "DrNykterstein"]',
    '[Black "penguingm1"]',
    '[Result "1-0"]',
    '[UTCDate "2026.05.20"]',
    '[UTCTime "18:25:01"]',
    '[WhiteElo "3150"]',
    '[BlackElo "3080"]',
    '[WhiteRatingDiff "+5"]',
    '[BlackRatingDiff "-5"]',
    '[Variant "Standard"]',
    '[TimeControl "180+2"]',
    '[ECO "C00"]',
    '[Opening "French Defense: Normal Variation"]',
    '[Termination "Normal"]',
    '',
    '1. e4 { [%clk 0:03:00] } 1... e6 { [%clk 0:03:00] } 2. d4 d5 3. Qh5 Nf6 4. Qxf7# 1-0',
].join('\n');

/** One line of GET /api/games/user/{user}?pgnInJson=true&clocks=true&opening=true (application/x-ndjson). */
function lichessGame(overrides: Partial<LichessGame> = {}): LichessGame {
    return {
        id: 'q7ZvsdUF',
        rated: true,
        variant: 'standard',
        speed: 'blitz',
        perf: 'blitz',
        createdAt: Date.parse('2026-05-20T18:25:01Z'),
        lastMoveAt: Date.parse('2026-05-20T18:30:00Z'),
        status: 'mate',
        players: {
            white: { user: { name: 'DrNykterstein', id: 'drnykterstein' }, rating: 3150, ratingDiff: 5 },
            black: { user: { name: 'penguingm1', id: 'penguingm1' }, rating: 3080, ratingDiff: -5 },
        },
        winner: 'white',
        opening: { eco: 'C00', name: 'French Defense: Normal Variation', ply: 4 },
        moves: 'e4 e6 d4 d5 Qh5 Nf6 Qxf7#',
        pgn: LICHESS_PGN,
        clock: { initial: 180, increment: 2, totalTime: 260 },
        ...overrides,
    };
}

const ndjson = (...games: unknown[]) => games.map((g) => (typeof g === 'string' ? g : JSON.stringify(g))).join('\n') + '\n';

describe('LichessService', () => {
    let http: { get: jest.Mock };
    let rateLimiter: { schedule: jest.Mock };
    let service: LichessService;

    beforeAll(() => Logger.overrideLogger(false));
    beforeEach(() => {
        jest.useFakeTimers();
        http = { get: jest.fn() };
        rateLimiter = { schedule: jest.fn((_platform: string, fn: () => Promise<unknown>) => fn()) };
        service = new LichessService(http as any, config, rateLimiter as any, new RetryService(config));
    });
    afterEach(() => jest.useRealTimers());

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

    const respond = (body: string) => http.get.mockReturnValueOnce(of({ data: body }));

    describe('fetchGamesSince', () => {
        const since = new Date('2026-05-01T00:00:00Z');

        it('requests the NDJSON export with the since/max params', async () => {
            respond('');
            await run(service.fetchGamesSince('DrNykterstein', since, 250));

            expect(http.get).toHaveBeenCalledWith(`${BASE}/games/user/DrNykterstein`, {
                headers: { Accept: 'application/x-ndjson' },
                params: {
                    since: since.getTime(),
                    max: 250,
                    pgnInJson: true,
                    clocks: true,
                    evals: false,
                    opening: true,
                },
                responseType: 'text',
                timeout: 120000,
            });
            expect(rateLimiter.schedule).toHaveBeenCalledWith('lichess', expect.any(Function));
        });

        it('parses a real-shaped NDJSON game into the internal format', async () => {
            respond(ndjson(lichessGame()));
            const onProgress = jest.fn();

            const games = await run(service.fetchGamesSince('DrNykterstein', since, 500, onProgress));

            expect(games).toEqual([
                {
                    externalId: 'q7ZvsdUF',
                    platform: Platform.LICHESS,
                    pgn: LICHESS_PGN,
                    whitePlayer: 'DrNykterstein',
                    blackPlayer: 'penguingm1',
                    whiteRating: 3150,
                    blackRating: 3080,
                    result: GameResult.WHITE_WIN,
                    termination: 'Checkmate',
                    timeControl: '3+2',
                    timeClass: TimeClass.BLITZ,
                    openingEco: 'C00',
                    openingName: 'French Defense: Normal Variation',
                    playedAt: new Date('2026-05-20T18:25:01Z'),
                    eventName: 'Rated Game',
                    site: 'Lichess.org',
                },
            ]);
            expect(onProgress).toHaveBeenCalledWith(1);
        });

        it.each([
            ['resign', 'black', GameResult.BLACK_WIN, 'Resignation'],
            ['outoftime', 'white', GameResult.WHITE_WIN, 'Time forfeit'],
            ['draw', undefined, GameResult.DRAW, 'Draw agreed'],
            ['stalemate', undefined, GameResult.DRAW, 'Stalemate'],
            ['timeout', 'white', GameResult.WHITE_WIN, 'Time forfeit'],
            ['insufficientMaterialClaim', undefined, GameResult.DRAW, 'InsufficientMaterialClaim'],
        ])('maps status=%s winner=%s to %s / %s', async (status, winner, result, termination) => {
            respond(ndjson(lichessGame({ status, winner })));
            const [game] = await run(service.fetchGamesSince('x', since));
            expect(game.result).toBe(result);
            expect(game.termination).toBe(termination);
        });

        it('handles anonymous opponents, casual games and missing opening', async () => {
            respond(
                ndjson(
                    lichessGame({
                        rated: false,
                        players: { white: { user: { name: 'DrNykterstein', id: 'drnykterstein' } }, black: {} },
                        opening: undefined,
                    }),
                ),
            );
            const [game] = await run(service.fetchGamesSince('DrNykterstein', since));
            expect(game).toMatchObject({
                whitePlayer: 'DrNykterstein',
                blackPlayer: 'Anonymous',
                blackRating: undefined,
                eventName: 'Casual Game',
                openingEco: undefined,
                openingName: undefined,
            });
        });

        it('falls back to the PGN TimeControl tag, then the speed estimate, when clock is missing', async () => {
            respond(
                ndjson(
                    lichessGame({ id: 'fromPgn', clock: undefined }),
                    lichessGame({
                        id: 'fromSpeed',
                        clock: undefined,
                        speed: 'rapid',
                        pgn: LICHESS_PGN.replace('[TimeControl "180+2"]\n', ''),
                    }),
                    lichessGame({ id: 'corresp', clock: undefined, speed: 'correspondence', pgn: '[TimeControl "-"]\n\n1. e4 *' }),
                ),
            );

            const games = await run(service.fetchGamesSince('x', since));

            expect(games.map((g) => [g.externalId, g.timeControl, g.timeClass])).toEqual([
                ['fromPgn', '180+2', TimeClass.BLITZ],
                ['fromSpeed', '10+0', TimeClass.RAPID],
                ['corresp', '-', TimeClass.DAILY],
            ]);
        });

        it('generates a PGN with headers when the export has none', async () => {
            respond(ndjson(lichessGame({ pgn: undefined, status: 'resign', winner: 'black' })));

            const [game] = await run(service.fetchGamesSince('x', since));

            expect(game.pgn).toBe(
                [
                    '[Event "Rated blitz game"]',
                    '[Site "https://lichess.org/q7ZvsdUF"]',
                    '[Date "2026.05.20"]',
                    '[White "DrNykterstein"]',
                    '[Black "penguingm1"]',
                    '[Result "0-1"]',
                    '[WhiteElo "3150"]',
                    '[BlackElo "3080"]',
                    '[ECO "C00"]',
                    '[Opening "French Defense: Normal Variation"]',
                    '[TimeControl "3+2"]',
                    '[Termination "Resignation"]',
                    '',
                    'e4 e6 d4 d5 Qh5 Nf6 Qxf7# 0-1',
                ].join('\n'),
            );
            expect(game.timeControl).toBe('3+2');
        });

        it('skips non-standard variants, blank lines and malformed JSON lines', async () => {
            respond(
                ndjson(
                    lichessGame({ id: 'std1' }),
                    lichessGame({ id: 'c960', variant: 'chess960' }),
                    '',
                    '{"id": "trunc',
                    lichessGame({ id: 'std2' }),
                ),
            );
            const games = await run(service.fetchGamesSince('x', since));
            expect(games.map((g) => g.externalId)).toEqual(['std1', 'std2']);
        });

        it('drops a game whose players block is missing instead of failing the batch', async () => {
            const broken = { ...lichessGame({ id: 'broken' }), players: undefined };
            respond(ndjson(broken, lichessGame({ id: 'ok' })));
            const games = await run(service.fetchGamesSince('x', since));
            expect(games.map((g) => g.externalId)).toEqual(['ok']);
        });

        it('returns [] for an empty export', async () => {
            respond('\n');
            await expect(run(service.fetchGamesSince('x', since))).resolves.toEqual([]);
        });

        it('retries a 429 and then returns the games', async () => {
            http.get.mockReturnValueOnce(throwError(() => httpError(429)));
            respond(ndjson(lichessGame()));

            const games = await run(service.fetchGamesSince('x', since));

            expect(games).toHaveLength(1);
            expect(http.get).toHaveBeenCalledTimes(2);
        });

        it('gives up after 2 retries on persistent server errors', async () => {
            http.get.mockReturnValue(throwError(() => httpError(502)));
            await expect(run(service.fetchGamesSince('x', since))).rejects.toThrow('status code 502');
            expect(http.get).toHaveBeenCalledTimes(3); // maxRetries: 2 for exports
        });

        it('does not retry a 404 for an unknown user', async () => {
            http.get.mockReturnValue(throwError(() => httpError(404)));
            await expect(run(service.fetchGamesSince('ghost', since))).rejects.toThrow('status code 404');
            expect(http.get).toHaveBeenCalledTimes(1);
        });
    });

    describe('profile lookups', () => {
        it('getProfile requests JSON and returns the payload', async () => {
            http.get.mockReturnValueOnce(of({ data: { id: 'drnykterstein', username: 'DrNykterstein' } }));
            await expect(run(service.getProfile('DrNykterstein'))).resolves.toEqual({
                id: 'drnykterstein',
                username: 'DrNykterstein',
            });
            expect(http.get).toHaveBeenCalledWith(`${BASE}/user/DrNykterstein`, {
                headers: { Accept: 'application/json' },
            });
        });

        it('userExists maps success/failure to a boolean', async () => {
            http.get.mockReturnValueOnce(of({ data: { id: 'a' } }));
            await expect(run(service.userExists('a'))).resolves.toBe(true);
            http.get.mockReturnValueOnce(throwError(() => httpError(404)));
            await expect(run(service.userExists('ghost'))).resolves.toBe(false);
        });
    });
});
