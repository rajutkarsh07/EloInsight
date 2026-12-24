import { Logger } from '@nestjs/common';
import { SyncService } from './sync.service';
import { GameResult, LinkedAccountInfo, ParsedGame, Platform, TimeClass } from '../common/types';

const NOW = new Date('2026-06-15T12:00:00Z');

type Row = Record<string, any>;

/**
 * Minimal in-memory Prisma double: enough behaviour (where-matching, create/update) for
 * dedup and job bookkeeping to be asserted on stored state rather than on call shapes.
 */
function createPrisma(seed: { linkedAccounts?: Row[]; games?: Row[] } = {}) {
    const linkedAccounts: Row[] = seed.linkedAccounts ?? [];
    const games: Row[] = seed.games ?? [];
    const syncJobs: Row[] = [];
    let seq = 0;

    const matches = (row: Row, where: Row = {}) => Object.entries(where).every(([k, v]) => row[k] === v);

    const prisma = {
        linkedAccount: {
            findMany: jest.fn(async ({ where, include }: any) =>
                linkedAccounts
                    .filter((a) => matches(a, where))
                    .map((a) => (include?.user ? { ...a, user: { id: a.userId, username: `user-${a.userId}` } } : { ...a })),
            ),
            findFirst: jest.fn(async ({ where }: any) => linkedAccounts.find((a) => matches(a, where)) ?? null),
            update: jest.fn(async ({ where, data }: any) => {
                const row = linkedAccounts.find((a) => a.id === where.id)!;
                Object.assign(row, data);
                return row;
            }),
        },
        syncJob: {
            create: jest.fn(async ({ data }: any) => {
                const row = { id: `job-${++seq}`, ...data };
                syncJobs.push(row);
                return row;
            }),
            update: jest.fn(async ({ where, data }: any) => {
                const row = syncJobs.find((j) => j.id === where.id)!;
                Object.assign(row, data);
                return row;
            }),
            findMany: jest.fn(),
        },
        game: {
            findFirst: jest.fn(async ({ where }: any) => games.find((g) => matches(g, where)) ?? null),
            create: jest.fn(async ({ data }: any) => {
                const row = { id: `game-${++seq}`, ...data };
                games.push(row);
                return row;
            }),
            update: jest.fn(async ({ where, data }: any) => {
                const row = games.find((g) => g.id === where.id)!;
                Object.assign(row, data);
                return row;
            }),
        },
    };

    return { prisma, linkedAccounts, games, syncJobs };
}

function parsedGame(overrides: Partial<ParsedGame> = {}): ParsedGame {
    return {
        externalId: '108543200011',
        platform: Platform.CHESS_COM,
        pgn: '[Event "Live Chess"]\n[White "Hikaru"]\n[Black "MagnusCarlsen"]\n\n1. e4 c5 1-0',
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
        playedAt: new Date('2026-06-10T18:30:00Z'),
        eventName: 'Rated Game',
        site: 'Chess.com',
        ...overrides,
    };
}

// LinkedAccount rows as Prisma Client returns them: enum *names* ('CHESS_COM'), not the
// @map'd database values ('chess.com').
const chessComAccount: Row = {
    id: 'acc-cc',
    userId: 'user-1',
    platform: 'CHESS_COM',
    platformUsername: 'hikaru',
    lastSyncAt: new Date('2026-06-10T08:00:00Z'),
    syncEnabled: true,
    isActive: true,
};
const lichessAccount: Row = {
    id: 'acc-li',
    userId: 'user-1',
    platform: 'LICHESS',
    platformUsername: 'DrNykterstein',
    lastSyncAt: null,
    syncEnabled: true,
    isActive: true,
};

const PLATFORM_FROM_DB: Record<string, Platform> = {
    CHESS_COM: Platform.CHESS_COM,
    LICHESS: Platform.LICHESS,
    MANUAL: Platform.MANUAL,
};

/** The LinkedAccountInfo contract syncAccount expects (local Platform enum values). */
const toInfo = (row: Row): LinkedAccountInfo => ({
    id: row.id,
    userId: row.userId,
    platform: PLATFORM_FROM_DB[row.platform],
    platformUsername: row.platformUsername,
    lastSyncAt: row.lastSyncAt ?? undefined,
    syncEnabled: row.syncEnabled,
});

const emptyResult = (overrides: Row = {}) => ({
    totalGames: 0,
    newGames: 0,
    skippedGames: 0,
    errors: [] as string[],
    duration: 0,
    ...overrides,
});

describe('SyncService', () => {
    let chessCom: { fetchGamesSince: jest.Mock };
    let lichess: { fetchGamesSince: jest.Mock };
    let config: { get: jest.Mock };

    beforeAll(() => Logger.overrideLogger(false));
    beforeEach(() => {
        jest.useFakeTimers();
        jest.setSystemTime(NOW);
        chessCom = { fetchGamesSince: jest.fn().mockResolvedValue([]) };
        lichess = { fetchGamesSince: jest.fn().mockResolvedValue([]) };
        config = { get: jest.fn((_key: string, def: unknown) => def) };
    });
    afterEach(() => jest.useRealTimers());

    function build(seed?: Parameters<typeof createPrisma>[0]) {
        const db = createPrisma(seed);
        const service = new SyncService(db.prisma as any, chessCom as any, lichess as any, config as any);
        return { ...db, service };
    }

    describe('syncAccount', () => {
        it('fetches Chess.com games since lastSyncAt - 1 day and stores them with mapped enums', async () => {
            const { service, games, syncJobs, linkedAccounts } = build({ linkedAccounts: [{ ...chessComAccount }] });
            chessCom.fetchGamesSince.mockResolvedValue([parsedGame()]);

            const result = await service.syncAccount(toInfo(chessComAccount));

            expect(chessCom.fetchGamesSince).toHaveBeenCalledWith('hikaru', new Date('2026-06-09T08:00:00Z'));
            expect(lichess.fetchGamesSince).not.toHaveBeenCalled();
            expect(result).toEqual({ totalGames: 1, newGames: 1, skippedGames: 0, errors: [], duration: 0 });

            expect(games).toHaveLength(1);
            expect(games[0]).toMatchObject({
                userId: 'user-1',
                platform: 'CHESS_COM',
                externalId: '108543200011',
                whitePlayer: 'Hikaru',
                blackPlayer: 'MagnusCarlsen',
                whiteRating: 3312,
                blackRating: 3290,
                userColor: 'WHITE', // linked username "hikaru" matches "Hikaru" case-insensitively
                result: 'WHITE_WIN',
                termination: 'Hikaru won by resignation',
                timeControl: '180+2',
                timeClass: 'BLITZ',
                openingEco: 'B45',
                openingName: 'Sicilian Defense Taimanov Variation',
                playedAt: new Date('2026-06-10T18:30:00Z'),
                analysisStatus: 'PENDING',
                syncedAt: NOW,
            });

            expect(syncJobs).toEqual([
                {
                    id: expect.any(String),
                    userId: 'user-1',
                    linkedAccountId: 'acc-cc',
                    status: 'COMPLETED',
                    startedAt: NOW,
                    completedAt: NOW,
                    totalGames: 1,
                    newGames: 1,
                    skippedGames: 0,
                    processedGames: 1,
                },
            ]);
            expect(linkedAccounts[0].lastSyncAt).toEqual(NOW);
        });

        it('fetches Lichess games with the default lookback and max-games limit on first sync', async () => {
            const { service, games } = build({ linkedAccounts: [{ ...lichessAccount }] });
            lichess.fetchGamesSince.mockResolvedValue([
                parsedGame({
                    externalId: 'q7ZvsdUF',
                    platform: Platform.LICHESS,
                    whitePlayer: 'penguingm1',
                    blackPlayer: 'DrNykterstein',
                    result: GameResult.DRAW,
                    timeClass: TimeClass.CLASSICAL,
                }),
            ]);

            await service.syncAccount(toInfo(lichessAccount));

            const sixMonthsAgo = new Date(NOW);
            sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);
            expect(lichess.fetchGamesSince).toHaveBeenCalledWith('DrNykterstein', sixMonthsAgo, 500);
            expect(games[0]).toMatchObject({
                platform: 'LICHESS',
                userColor: 'BLACK',
                result: 'DRAW',
                timeClass: 'CLASSICAL',
            });
        });

        it('honours SYNC_DEFAULT_LOOKBACK_MONTHS and SYNC_MAX_GAMES_PER_FETCH', async () => {
            config.get.mockImplementation(
                (key: string, def: unknown) =>
                    ({ SYNC_DEFAULT_LOOKBACK_MONTHS: 1, SYNC_MAX_GAMES_PER_FETCH: 50 } as Row)[key] ?? def,
            );
            const { service } = build({ linkedAccounts: [{ ...lichessAccount }] });

            await service.syncAccount(toInfo(lichessAccount));

            expect(lichess.fetchGamesSince).toHaveBeenCalledWith('DrNykterstein', new Date('2026-05-15T12:00:00Z'), 50);
        });

        it('stores userColor null and timeClass null when they cannot be determined', async () => {
            const { service, games } = build({ linkedAccounts: [{ ...chessComAccount }] });
            chessCom.fetchGamesSince.mockResolvedValue([
                parsedGame({ whitePlayer: 'someone', blackPlayer: 'else', timeClass: undefined, result: GameResult.ONGOING }),
            ]);

            await service.syncAccount(toInfo(chessComAccount));

            expect(games[0]).toMatchObject({ userColor: null, timeClass: null, result: 'ONGOING' });
        });

        describe('deduplication', () => {
            it('inserts a game seen twice in the same fetch only once', async () => {
                const { service, games, syncJobs } = build({ linkedAccounts: [{ ...chessComAccount }] });
                chessCom.fetchGamesSince.mockResolvedValue([parsedGame(), parsedGame(), parsedGame({ externalId: '2' })]);

                const result = await service.syncAccount(toInfo(chessComAccount));

                expect(games.map((g) => g.externalId)).toEqual(['108543200011', '2']);
                expect(result).toMatchObject({ totalGames: 3, newGames: 2, skippedGames: 1 });
                expect(syncJobs[0]).toMatchObject({ newGames: 2, skippedGames: 1, totalGames: 3 });
            });

            it('does not re-insert games already stored by a previous sync', async () => {
                const { service, games } = build({ linkedAccounts: [{ ...chessComAccount }] });
                chessCom.fetchGamesSince.mockResolvedValue([parsedGame()]);

                await service.syncAccount(toInfo(chessComAccount));
                const second = await service.syncAccount(toInfo(chessComAccount));

                expect(games).toHaveLength(1);
                expect(second).toMatchObject({ totalGames: 1, newGames: 0, skippedGames: 1 });
            });

            it('fills missing termination/timeControl on an existing row without duplicating it', async () => {
                const { service, games, prisma } = build({
                    linkedAccounts: [{ ...chessComAccount }],
                    games: [
                        {
                            id: 'g-old',
                            userId: 'user-1',
                            platform: 'CHESS_COM',
                            externalId: '108543200011',
                            pgn: 'old pgn',
                            termination: null,
                            timeControl: null,
                        },
                    ],
                });
                chessCom.fetchGamesSince.mockResolvedValue([parsedGame()]);

                const result = await service.syncAccount(toInfo(chessComAccount));

                expect(result).toMatchObject({ newGames: 0, skippedGames: 1 });
                expect(prisma.game.create).not.toHaveBeenCalled();
                expect(games).toEqual([
                    expect.objectContaining({
                        id: 'g-old',
                        termination: 'Hikaru won by resignation',
                        timeControl: '180+2',
                        pgn: parsedGame().pgn,
                    }),
                ]);
            });

            it('leaves a complete existing row untouched and ignores a "-" time control', async () => {
                const existing = {
                    id: 'g-old',
                    userId: 'user-1',
                    platform: 'CHESS_COM',
                    externalId: '108543200011',
                    pgn: 'old pgn',
                    termination: 'Checkmate',
                    timeControl: null,
                };
                const { service, prisma } = build({ linkedAccounts: [{ ...chessComAccount }], games: [existing] });
                chessCom.fetchGamesSince.mockResolvedValue([parsedGame({ timeControl: '-' })]);

                await service.syncAccount(toInfo(chessComAccount));

                expect(prisma.game.update).not.toHaveBeenCalled();
                expect(existing).toMatchObject({ pgn: 'old pgn', termination: 'Checkmate', timeControl: null });
            });

            it('treats the same externalId on different platforms as different games', async () => {
                const { service, games } = build({
                    linkedAccounts: [{ ...chessComAccount }],
                    games: [{ id: 'g-li', userId: 'user-1', platform: 'LICHESS', externalId: '108543200011' }],
                });
                chessCom.fetchGamesSince.mockResolvedValue([parsedGame()]);

                const result = await service.syncAccount(toInfo(chessComAccount));

                expect(result.newGames).toBe(1);
                expect(games).toHaveLength(2);
            });

            // The DB unique key is (userId, platform, externalId): when two EloInsight users
            // play each other, each must get their own copy of the game.
            it('stores a game for a user even if another user already has the same platform game', async () => {
                const { service, games } = build({
                    linkedAccounts: [{ ...chessComAccount }],
                    games: [{ id: 'other', userId: 'user-2', platform: 'CHESS_COM', externalId: '108543200011' }],
                });
                chessCom.fetchGamesSince.mockResolvedValue([parsedGame()]);

                const result = await service.syncAccount(toInfo(chessComAccount));

                expect(result.newGames).toBe(1);
                expect(games.filter(g => g.externalId === '108543200011').map(g => g.userId).sort())
                    .toEqual(['user-1', 'user-2']);
            });
        });

        it('counts a game that fails to save as skipped and records the error, then keeps going', async () => {
            const { service, games, prisma, syncJobs } = build({ linkedAccounts: [{ ...chessComAccount }] });
            chessCom.fetchGamesSince.mockResolvedValue([parsedGame({ externalId: 'bad' }), parsedGame({ externalId: 'good' })]);
            const realCreate = prisma.game.create.getMockImplementation()!;
            prisma.game.create.mockImplementation(async (args: any) => {
                if (args.data.externalId === 'bad') throw new Error('value too long for column "pgn"');
                return realCreate(args);
            });

            const result = await service.syncAccount(toInfo(chessComAccount));

            expect(result).toMatchObject({
                totalGames: 2,
                newGames: 1,
                skippedGames: 1,
                errors: ['Game bad: Error: value too long for column "pgn"'],
            });
            expect(games.map((g) => g.externalId)).toEqual(['good']);
            expect(syncJobs[0].status).toBe('COMPLETED');
        });

        it('marks the job FAILED with the error and keeps lastSyncAt when the platform API fails', async () => {
            const { service, syncJobs, linkedAccounts, games } = build({ linkedAccounts: [{ ...chessComAccount }] });
            chessCom.fetchGamesSince.mockRejectedValue(new Error('Request failed with status code 503'));

            const result = await service.syncAccount(toInfo(chessComAccount));

            expect(result).toMatchObject({
                totalGames: 0,
                newGames: 0,
                errors: ['Request failed with status code 503'],
            });
            expect(syncJobs).toEqual([
                {
                    id: expect.any(String),
                    userId: 'user-1',
                    linkedAccountId: 'acc-cc',
                    status: 'FAILED',
                    startedAt: NOW,
                    completedAt: NOW,
                    errorMessage: 'Request failed with status code 503',
                },
            ]);
            expect(linkedAccounts[0].lastSyncAt).toEqual(new Date('2026-06-10T08:00:00Z'));
            expect(games).toHaveLength(0);
        });

        it('stringifies non-Error rejections into the job error message', async () => {
            const { service, syncJobs } = build({ linkedAccounts: [{ ...chessComAccount }] });
            chessCom.fetchGamesSince.mockRejectedValue('socket closed');

            const result = await service.syncAccount(toInfo(chessComAccount));

            expect(result.errors).toEqual(['socket closed']);
            expect(syncJobs[0]).toMatchObject({ status: 'FAILED', errorMessage: 'socket closed' });
        });

        it('reports the elapsed duration', async () => {
            const { service } = build({ linkedAccounts: [{ ...chessComAccount }] });
            chessCom.fetchGamesSince.mockImplementation(async () => {
                jest.setSystemTime(NOW.getTime() + 1500);
                return [];
            });
            const result = await service.syncAccount(toInfo(chessComAccount));
            expect(result.duration).toBe(1500);
        });

        it('completes with no games for an unsupported platform', async () => {
            const manual = { ...chessComAccount, id: 'acc-m', platform: 'MANUAL' };
            const { service, syncJobs } = build({ linkedAccounts: [manual] });

            const result = await service.syncAccount(toInfo(manual));

            expect(chessCom.fetchGamesSince).not.toHaveBeenCalled();
            expect(lichess.fetchGamesSince).not.toHaveBeenCalled();
            expect(result.totalGames).toBe(0);
            expect(syncJobs[0].status).toBe('COMPLETED');
        });
    });

    // syncUser / scheduledSync / findSyncableAccount load accounts from Prisma and hand them to
    // syncAccount. These tests spy on syncAccount to assert orchestration.
    const infoFor = (row: Row) =>
        expect.objectContaining({
            id: row.id,
            userId: row.userId,
            platformUsername: row.platformUsername,
            lastSyncAt: row.lastSyncAt ?? undefined,
            syncEnabled: true,
        });

    // Prisma Client returns Platform enum *names* ('CHESS_COM' / 'LICHESS'); these paths must
    // map them to the local Platform enum ('chess.com' / 'lichess') or no games are fetched.
    describe('platform mapping for accounts loaded from the database', () => {
        it('syncUser fetches Chess.com and Lichess games for the loaded accounts', async () => {
            const { service, games } = build({ linkedAccounts: [{ ...chessComAccount }, { ...lichessAccount }] });
            chessCom.fetchGamesSince.mockResolvedValue([parsedGame()]);
            lichess.fetchGamesSince.mockResolvedValue([parsedGame({ externalId: 'AbCdEfGh', platform: Platform.LICHESS })]);

            const results = await service.syncUser('user-1');

            expect(chessCom.fetchGamesSince).toHaveBeenCalledWith('hikaru', expect.any(Date));
            expect(lichess.fetchGamesSince).toHaveBeenCalledWith('DrNykterstein', expect.any(Date), expect.anything());
            expect(results.map(r => r.newGames)).toEqual([1, 1]);
            expect(games.map(g => g.platform).sort()).toEqual(['CHESS_COM', 'LICHESS']);
        });

        it('scheduledSync fetches games for every account', async () => {
            const { service } = build({ linkedAccounts: [{ ...chessComAccount }, { ...lichessAccount }] });

            await service.scheduledSync();

            expect(chessCom.fetchGamesSince).toHaveBeenCalledTimes(1);
            expect(lichess.fetchGamesSince).toHaveBeenCalledTimes(1);
        });

        it('findSyncableAccount returns the local Platform value', async () => {
            const { service } = build({ linkedAccounts: [{ ...lichessAccount }] });
            await expect(service.findSyncableAccount('acc-li')).resolves.toMatchObject({ platform: Platform.LICHESS });
        });
    });

    describe('syncUser', () => {
        it('syncs every enabled, active account of the user, in order, returning each result', async () => {
            const { service } = build({
                linkedAccounts: [
                    { ...chessComAccount },
                    { ...lichessAccount },
                    { ...lichessAccount, id: 'acc-disabled', syncEnabled: false },
                    { ...chessComAccount, id: 'acc-inactive', isActive: false },
                    { ...chessComAccount, id: 'acc-other-user', userId: 'user-2' },
                ],
            });
            const spy = jest
                .spyOn(service, 'syncAccount')
                .mockResolvedValueOnce(emptyResult({ totalGames: 3, newGames: 3 }))
                .mockResolvedValueOnce(emptyResult({ totalGames: 2, newGames: 1, skippedGames: 1 }));

            const results = await service.syncUser('user-1');

            expect(spy.mock.calls.map(([info]) => info.id)).toEqual(['acc-cc', 'acc-li']);
            expect(spy).toHaveBeenNthCalledWith(1, infoFor(chessComAccount));
            expect(spy).toHaveBeenNthCalledWith(2, infoFor(lichessAccount));
            expect(results.map((r) => [r.newGames, r.skippedGames])).toEqual([
                [3, 0],
                [1, 1],
            ]);
        });

        it('continues with the other accounts when one account sync reports a platform failure', async () => {
            const { service } = build({ linkedAccounts: [{ ...chessComAccount }, { ...lichessAccount }] });
            // syncAccount converts API errors into a failed result (see syncAccount tests).
            const spy = jest
                .spyOn(service, 'syncAccount')
                .mockResolvedValueOnce(emptyResult({ errors: ['Request failed with status code 429'] }))
                .mockResolvedValueOnce(emptyResult({ totalGames: 1, newGames: 1 }));

            const results = await service.syncUser('user-1');

            expect(spy).toHaveBeenCalledTimes(2);
            expect(results).toEqual([
                emptyResult({ errors: ['Request failed with status code 429'] }),
                emptyResult({ totalGames: 1, newGames: 1 }),
            ]);
        });

        it('returns [] and creates no jobs when the user has no syncable accounts', async () => {
            const { service, prisma } = build({ linkedAccounts: [{ ...chessComAccount, syncEnabled: false }] });
            await expect(service.syncUser('user-1')).resolves.toEqual([]);
            expect(prisma.syncJob.create).not.toHaveBeenCalled();
        });

        it('records a FAILED job per failing account through the real syncAccount', async () => {
            const { service, syncJobs } = build({ linkedAccounts: [{ ...chessComAccount }, { ...lichessAccount }] });
            const real = service.syncAccount.bind(service);
            // Feed syncAccount the contract-shaped info so the platform branch is exercised.
            jest.spyOn(service, 'syncAccount').mockImplementation((info) =>
                real({ ...info, platform: PLATFORM_FROM_DB[info.platform as string] ?? info.platform }),
            );
            chessCom.fetchGamesSince.mockRejectedValue(new Error('Request failed with status code 429'));
            lichess.fetchGamesSince.mockResolvedValue([parsedGame({ externalId: 'li1', platform: Platform.LICHESS })]);

            const results = await service.syncUser('user-1');

            expect(results.map((r) => [r.newGames, r.errors])).toEqual([
                [0, ['Request failed with status code 429']],
                [1, []],
            ]);
            expect(syncJobs.map((j) => [j.linkedAccountId, j.status, j.errorMessage])).toEqual([
                ['acc-cc', 'FAILED', 'Request failed with status code 429'],
                ['acc-li', 'COMPLETED', undefined],
            ]);
        });
    });

    describe('findSyncableAccount', () => {
        it('returns the account info for an enabled, active account', async () => {
            const { service } = build({ linkedAccounts: [{ ...chessComAccount }] });
            await expect(service.findSyncableAccount('acc-cc')).resolves.toEqual(infoFor(chessComAccount));
        });

        it('normalises a null lastSyncAt to undefined', async () => {
            const { service } = build({ linkedAccounts: [{ ...lichessAccount }] });
            const info = await service.findSyncableAccount('acc-li');
            expect(info).not.toBeNull();
            expect(info!.lastSyncAt).toBeUndefined();
        });

        it.each([
            ['unknown id', 'missing'],
            ['sync disabled', 'acc-off'],
            ['inactive', 'acc-gone'],
        ])('returns null for %s', async (_label, id) => {
            const { service } = build({
                linkedAccounts: [
                    { ...chessComAccount, id: 'acc-off', syncEnabled: false },
                    { ...chessComAccount, id: 'acc-gone', isActive: false },
                ],
            });
            await expect(service.findSyncableAccount(id)).resolves.toBeNull();
        });
    });

    describe('scheduledSync', () => {
        it('syncs every enabled, active account across users and isolates a throwing account', async () => {
            const accounts = [
                { ...chessComAccount },
                { ...lichessAccount, id: 'acc-li-2', userId: 'user-2', platformUsername: 'penguingm1' },
                { ...chessComAccount, id: 'acc-cc-3', userId: 'user-3', platformUsername: 'fabi' },
                { ...chessComAccount, id: 'acc-off', userId: 'user-4', syncEnabled: false },
                { ...chessComAccount, id: 'acc-gone', userId: 'user-5', isActive: false },
            ];
            const { service, prisma } = build({ linkedAccounts: accounts });
            const spy = jest
                .spyOn(service, 'syncAccount')
                .mockRejectedValueOnce(new Error('connection reset'))
                .mockResolvedValue(emptyResult());

            await expect(service.scheduledSync()).resolves.toBeUndefined();

            expect(prisma.linkedAccount.findMany).toHaveBeenCalledWith(
                expect.objectContaining({ where: { syncEnabled: true, isActive: true } }),
            );
            expect(spy.mock.calls.map(([info]) => info.id)).toEqual(['acc-cc', 'acc-li-2', 'acc-cc-3']);
            expect(spy).toHaveBeenNthCalledWith(2, infoFor(accounts[1]));
        });

        it('keeps going when the sync job row cannot be created for one account', async () => {
            const { service, prisma, syncJobs } = build({
                linkedAccounts: [{ ...chessComAccount }, { ...lichessAccount, userId: 'user-2' }],
            });
            const realCreate = prisma.syncJob.create.getMockImplementation()!;
            prisma.syncJob.create.mockRejectedValueOnce(new Error('connection reset')).mockImplementation(realCreate);

            await expect(service.scheduledSync()).resolves.toBeUndefined();

            expect(prisma.syncJob.create).toHaveBeenCalledTimes(2);
            expect(syncJobs.map((j) => j.linkedAccountId)).toEqual(['acc-li']);
        });

        it('skips a run while the previous one is still in progress, then allows the next', async () => {
            const { service, prisma } = build({ linkedAccounts: [{ ...chessComAccount }] });
            let release!: () => void;
            jest.spyOn(service, 'syncAccount').mockImplementationOnce(
                () => new Promise((resolve) => (release = () => resolve(emptyResult()))),
            );

            const first = service.scheduledSync();
            await jest.advanceTimersByTimeAsync(0);
            await service.scheduledSync(); // overlapping trigger is a no-op
            expect(prisma.linkedAccount.findMany).toHaveBeenCalledTimes(1);

            release();
            await first;
            await service.scheduledSync();
            expect(prisma.linkedAccount.findMany).toHaveBeenCalledTimes(2);
        });

        it('swallows a failure to load accounts and resets the running flag', async () => {
            const { service, prisma } = build();
            prisma.linkedAccount.findMany.mockRejectedValueOnce(new Error('db down'));

            await expect(service.scheduledSync()).resolves.toBeUndefined();
            await service.scheduledSync();

            expect(prisma.linkedAccount.findMany).toHaveBeenCalledTimes(2);
        });
    });

    describe('getSyncStatus', () => {
        it('returns the 10 most recent jobs flattened with their account', async () => {
            const { service, prisma } = build();
            prisma.syncJob.findMany.mockResolvedValue([
                {
                    id: 'job-2',
                    status: 'FAILED',
                    totalGames: null,
                    newGames: 0,
                    skippedGames: 0,
                    errorMessage: 'Request failed with status code 503',
                    startedAt: NOW,
                    completedAt: NOW,
                    linkedAccount: { platform: 'LICHESS', platformUsername: 'DrNykterstein' },
                },
                {
                    id: 'job-1',
                    status: 'COMPLETED',
                    totalGames: 12,
                    newGames: 10,
                    skippedGames: 2,
                    errorMessage: null,
                    startedAt: new Date('2026-06-14T00:00:00Z'),
                    completedAt: new Date('2026-06-14T00:01:00Z'),
                    linkedAccount: { platform: 'CHESS_COM', platformUsername: 'hikaru' },
                },
            ]);

            const status = await service.getSyncStatus('user-1');

            expect(prisma.syncJob.findMany).toHaveBeenCalledWith(
                expect.objectContaining({ where: { userId: 'user-1' }, orderBy: { createdAt: 'desc' }, take: 10 }),
            );
            expect(status).toEqual([
                {
                    id: 'job-2',
                    platform: 'LICHESS',
                    username: 'DrNykterstein',
                    status: 'FAILED',
                    totalGames: null,
                    newGames: 0,
                    skippedGames: 0,
                    error: 'Request failed with status code 503',
                    startedAt: NOW,
                    completedAt: NOW,
                },
                {
                    id: 'job-1',
                    platform: 'CHESS_COM',
                    username: 'hikaru',
                    status: 'COMPLETED',
                    totalGames: 12,
                    newGames: 10,
                    skippedGames: 2,
                    error: null,
                    startedAt: new Date('2026-06-14T00:00:00Z'),
                    completedAt: new Date('2026-06-14T00:01:00Z'),
                },
            ]);
        });
    });
});
