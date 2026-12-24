import { BadRequestException, NotFoundException } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { AdminService } from './admin.service';

type Model = Record<string, jest.Mock>;

function model(): Model {
  return {
    findMany: jest.fn().mockResolvedValue([]),
    findUnique: jest.fn().mockResolvedValue(null),
    findFirst: jest.fn().mockResolvedValue(null),
    count: jest.fn().mockResolvedValue(0),
    create: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
    deleteMany: jest.fn(),
  };
}

function setup() {
  const prisma = {
    user: model(),
    game: model(),
    analysis: model(),
    analysisJob: model(),
    linkedAccount: model(),
    syncJob: model(),
    userStatistics: model(),
    openingStatistics: model(),
    // Array form: resolve every queued operation.
    $transaction: jest.fn((ops: Promise<unknown>[]) => Promise.all(ops)),
  };
  const analysisQueue = { cancel: jest.fn(), retry: jest.fn(), updatePriority: jest.fn() };
  const service = new AdminService(prisma as any, analysisQueue as any);
  return { service, prisma, analysisQueue };
}

describe('AdminService', () => {
  afterEach(() => jest.useRealTimers());

  describe('dashboard', () => {
    it('returns the counts from Prisma under their names', async () => {
      jest.useFakeTimers({ now: new Date('2026-03-08T12:00:00Z') });
      const { service, prisma } = setup();
      prisma.user.count.mockResolvedValueOnce(100).mockResolvedValueOnce(12);
      prisma.game.count.mockResolvedValueOnce(5000).mockResolvedValueOnce(300);
      prisma.analysis.count.mockResolvedValueOnce(4000).mockResolvedValueOnce(250);
      prisma.analysisJob.count.mockResolvedValueOnce(7);

      await expect(service.getDashboardStats()).resolves.toEqual({
        totalUsers: 100,
        totalGames: 5000,
        totalAnalyses: 4000,
        pendingJobs: 7,
        activeUsers: 12,
        gamesThisWeek: 300,
        analysesThisWeek: 250,
      });
      const weekAgo = new Date('2026-03-01T12:00:00Z');
      expect(prisma.user.count).toHaveBeenNthCalledWith(1, { where: { deletedAt: null } });
      expect(prisma.analysisJob.count).toHaveBeenCalledWith({ where: { status: { in: ['QUEUED', 'RUNNING'] } } });
      expect(prisma.game.count).toHaveBeenNthCalledWith(2, { where: { createdAt: { gte: weekAgo } } });
      expect(prisma.analysis.count).toHaveBeenNthCalledWith(2, { where: { createdAt: { gte: weekAgo } } });
    });

    it('merges recent activity newest-first and caps it at 10', async () => {
      const { service, prisma } = setup();
      const at = (d: number) => new Date(Date.UTC(2026, 0, d));
      prisma.user.findMany.mockResolvedValue(
        [1, 3, 5, 7, 9].map((d) => ({ id: `u${d}`, username: `user${d}`, createdAt: at(d) })),
      );
      prisma.game.findMany.mockResolvedValue(
        [2, 4, 6, 8, 10].map((d) => ({ id: `g${d}`, whitePlayer: 'W', blackPlayer: 'B', createdAt: at(d) })),
      );
      prisma.analysis.findMany.mockResolvedValue([{ id: 'a', gameId: 'abcdef1234567890', analyzedAt: at(11) }]);

      const activity = await service.getRecentActivity();

      expect(activity).toHaveLength(10);
      expect(activity[0]).toEqual({ type: 'analysis', message: 'Analysis completed for game abcdef12...', timestamp: at(11) });
      expect(activity[1]).toEqual({ type: 'game', message: 'Game: W vs B', timestamp: at(10) });
      expect(activity[2]).toEqual({ type: 'user', message: 'New user: user9', timestamp: at(9) });
      const times = activity.map((a) => a.timestamp.getTime());
      expect(times).toEqual([...times].sort((a, b) => b - a));
      // The oldest entry (user1) is dropped.
      expect(activity.map((a) => a.message)).not.toContain('New user: user1');
    });
  });

  describe('pagination', () => {
    const cases: Array<[string, 'user' | 'game' | 'analysis' | 'linkedAccount' | 'syncJob' | 'analysisJob']> = [
      ['getUsers', 'user'],
      ['getGames', 'game'],
      ['getAnalyses', 'analysis'],
      ['getLinkedAccounts', 'linkedAccount'],
      ['getSyncJobs', 'syncJob'],
      ['getAnalysisJobs', 'analysisJob'],
    ];

    it.each(cases)('%s defaults to page 1, limit 10', async (method, modelName) => {
      const { service, prisma } = setup();
      prisma[modelName].findMany.mockResolvedValue([{ id: 'row' }]);
      prisma[modelName].count.mockResolvedValue(1);

      const result = await (service as any)[method]({});

      expect(result).toEqual({ data: [{ id: 'row' }], meta: { total: 1, page: 1, limit: 10, totalPages: 1 } });
      expect(prisma[modelName].findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 0, take: 10 }));
    });

    it.each(cases)('%s computes skip and totalPages from page/limit/total', async (method, modelName) => {
      const { service, prisma } = setup();
      prisma[modelName].count.mockResolvedValue(51);

      const result = await (service as any)[method]({ page: 3, limit: 25 });

      expect(result.meta).toEqual({ total: 51, page: 3, limit: 25, totalPages: 3 });
      expect(prisma[modelName].findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 50, take: 25 }));
      // The count uses the same filter as the page query.
      const { where } = prisma[modelName].findMany.mock.calls[0][0];
      expect(prisma[modelName].count).toHaveBeenCalledWith({ where });
    });

    it.each(cases)('%s reports zero pages when there are no rows', async (method) => {
      const { service } = setup();
      const result = await (service as any)[method]({ page: 1, limit: 10 });
      expect(result).toEqual({ data: [], meta: { total: 0, page: 1, limit: 10, totalPages: 0 } });
    });
  });

  describe('users', () => {
    it('getUsers excludes deleted users and applies search and isActive filters', async () => {
      const { service, prisma } = setup();
      await service.getUsers({ search: 'mag', isActive: false });

      const args = prisma.user.findMany.mock.calls[0][0];
      expect(args.where).toEqual({
        deletedAt: null,
        isActive: false,
        OR: [
          { username: { contains: 'mag', mode: 'insensitive' } },
          { email: { contains: 'mag', mode: 'insensitive' } },
        ],
      });
      expect(args.orderBy).toEqual({ createdAt: 'desc' });
      // Never select password hashes.
      expect(args.select).not.toHaveProperty('passwordHash');
      expect(args.select.email).toBe(true);
    });

    it('getUsers without filters only excludes deleted users', async () => {
      const { service, prisma } = setup();
      await service.getUsers({});
      expect(prisma.user.findMany.mock.calls[0][0].where).toEqual({ deletedAt: null });
    });

    it('getUserById returns the user and never selects tokens or password hashes', async () => {
      const { service, prisma } = setup();
      const user = { id: 'u1', username: 'magnus' };
      prisma.user.findUnique.mockResolvedValue(user);

      await expect(service.getUserById('u1')).resolves.toBe(user);
      const { where, select } = prisma.user.findUnique.mock.calls[0][0];
      expect(where).toEqual({ id: 'u1' });
      expect(select).not.toHaveProperty('passwordHash');
      expect(select.linkedAccounts.select).not.toHaveProperty('accessToken');
      expect(select.linkedAccounts.select).not.toHaveProperty('refreshToken');
    });

    it('getUserById throws NotFound for an unknown id', async () => {
      const { service } = setup();
      await expect(service.getUserById('missing')).rejects.toThrow(new NotFoundException('User not found'));
    });

    it('createUser hashes the password and creates profile and settings', async () => {
      const { service, prisma } = setup();
      prisma.user.create.mockImplementation(async ({ data }) => ({ id: 'new', username: data.username }));

      const result = await service.createUser({ username: 'neo', email: 'neo@example.com', password: 's3cret-pass' });

      expect(result).toEqual({ id: 'new', username: 'neo' });
      expect(prisma.user.findFirst).toHaveBeenCalledWith({
        where: { OR: [{ email: 'neo@example.com' }, { username: 'neo' }] },
      });
      const { data, select } = prisma.user.create.mock.calls[0][0];
      expect(data).toMatchObject({
        username: 'neo',
        email: 'neo@example.com',
        emailVerified: false,
        settings: { create: {} },
        profile: { create: {} },
      });
      expect(data).not.toHaveProperty('password');
      expect(data.passwordHash).not.toBe('s3cret-pass');
      await expect(bcrypt.compare('s3cret-pass', data.passwordHash)).resolves.toBe(true);
      expect(select).not.toHaveProperty('passwordHash');
    });

    it('createUser honours emailVerified', async () => {
      const { service, prisma } = setup();
      prisma.user.create.mockResolvedValue({});
      await service.createUser({ username: 'a', email: 'a@x.io', password: 'pw', emailVerified: true });
      expect(prisma.user.create.mock.calls[0][0].data.emailVerified).toBe(true);
    });

    it('createUser rejects a duplicate email or username', async () => {
      const { service, prisma } = setup();
      prisma.user.findFirst.mockResolvedValue({ id: 'taken' });

      await expect(
        service.createUser({ username: 'neo', email: 'neo@example.com', password: 'pw' }),
      ).rejects.toThrow(new BadRequestException('User with this email or username already exists'));
      expect(prisma.user.create).not.toHaveBeenCalled();
    });

    it('updateUser writes the given fields', async () => {
      const { service, prisma } = setup();
      prisma.user.findUnique.mockResolvedValue({ id: 'u1' });
      prisma.user.update.mockResolvedValue({ id: 'u1', isActive: false });

      await expect(service.updateUser('u1', { isActive: false })).resolves.toEqual({ id: 'u1', isActive: false });
      const args = prisma.user.update.mock.calls[0][0];
      expect(args.where).toEqual({ id: 'u1' });
      expect(args.data).toEqual({ isActive: false });
      expect(args.select).not.toHaveProperty('passwordHash');
    });

    it('updateUser throws NotFound and writes nothing for an unknown id', async () => {
      const { service, prisma } = setup();
      await expect(service.updateUser('missing', { username: 'x' })).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.user.update).not.toHaveBeenCalled();
    });

    it('deleteUser deletes an existing user', async () => {
      const { service, prisma } = setup();
      prisma.user.findUnique.mockResolvedValue({ id: 'u1' });

      await expect(service.deleteUser('u1')).resolves.toEqual({ success: true });
      expect(prisma.user.delete).toHaveBeenCalledWith({ where: { id: 'u1' } });
    });

    it('deleteUser throws NotFound for an unknown id', async () => {
      const { service, prisma } = setup();
      await expect(service.deleteUser('missing')).rejects.toThrow(new NotFoundException('User not found'));
      expect(prisma.user.delete).not.toHaveBeenCalled();
    });

    it('softDeleteUser marks the user deleted and inactive', async () => {
      jest.useFakeTimers({ now: new Date('2026-05-05T05:05:05Z') });
      const { service, prisma } = setup();
      prisma.user.update.mockResolvedValue({ id: 'u1' });

      await service.softDeleteUser('u1');

      const args = prisma.user.update.mock.calls[0][0];
      expect(args.where).toEqual({ id: 'u1' });
      expect(args.data).toEqual({ deletedAt: new Date('2026-05-05T05:05:05Z'), isActive: false });
      expect(args.select).not.toHaveProperty('passwordHash');
    });

    it('restoreUser clears deletedAt and reactivates', async () => {
      const { service, prisma } = setup();
      await service.restoreUser('u1');
      expect(prisma.user.update.mock.calls[0][0].data).toEqual({ deletedAt: null, isActive: true });
    });
  });

  describe('games', () => {
    it('getGames applies userId, platform and analysisStatus filters', async () => {
      const { service, prisma } = setup();
      await service.getGames({ userId: 'u1', platform: 'LICHESS', analysisStatus: 'COMPLETED' });
      const args = prisma.game.findMany.mock.calls[0][0];
      expect(args.where).toEqual({ userId: 'u1', platform: 'LICHESS', analysisStatus: 'COMPLETED' });
      expect(args.orderBy).toEqual({ playedAt: 'desc' });
    });

    it('getGames without filters uses an empty where', async () => {
      const { service, prisma } = setup();
      await service.getGames({});
      expect(prisma.game.findMany.mock.calls[0][0].where).toEqual({});
    });

    it('getGameById returns the game with moves in order', async () => {
      const { service, prisma } = setup();
      const game = { id: 'g1' };
      prisma.game.findUnique.mockResolvedValue(game);

      await expect(service.getGameById('g1')).resolves.toBe(game);
      expect(prisma.game.findUnique.mock.calls[0][0].include.moves.orderBy).toEqual({ halfMove: 'asc' });
    });

    it.each(['getGameById', 'deleteGame', 'requeueGameAnalysis'])(
      '%s throws NotFound for an unknown game',
      async (method) => {
        const { service, prisma } = setup();
        await expect((service as any)[method]('missing')).rejects.toThrow(new NotFoundException('Game not found'));
        expect(prisma.game.delete).not.toHaveBeenCalled();
        expect(prisma.$transaction).not.toHaveBeenCalled();
      },
    );

    it('updateGame writes the data and throws NotFound for an unknown game', async () => {
      const { service, prisma } = setup();
      await expect(service.updateGame('missing', { openingEco: 'B90' })).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.game.update).not.toHaveBeenCalled();

      prisma.game.findUnique.mockResolvedValue({ id: 'g1' });
      prisma.game.update.mockResolvedValue({ id: 'g1', openingEco: 'B90' });
      await expect(service.updateGame('g1', { openingEco: 'B90' })).resolves.toEqual({ id: 'g1', openingEco: 'B90' });
      expect(prisma.game.update).toHaveBeenCalledWith({ where: { id: 'g1' }, data: { openingEco: 'B90' } });
    });

    it('deleteGame deletes an existing game', async () => {
      const { service, prisma } = setup();
      prisma.game.findUnique.mockResolvedValue({ id: 'g1' });
      await expect(service.deleteGame('g1')).resolves.toEqual({ success: true });
      expect(prisma.game.delete).toHaveBeenCalledWith({ where: { id: 'g1' } });
    });

    it('requeueGameAnalysis drops old analyses and marks the game PENDING in one transaction', async () => {
      jest.useFakeTimers({ now: new Date('2026-02-02T02:02:02Z') });
      const { service, prisma } = setup();
      prisma.game.findUnique.mockResolvedValue({ id: 'g1' });
      prisma.analysis.deleteMany.mockReturnValue('delete-op');
      prisma.game.update.mockReturnValue('update-op');

      await expect(service.requeueGameAnalysis('g1')).resolves.toEqual({ success: true });

      expect(prisma.analysis.deleteMany).toHaveBeenCalledWith({ where: { gameId: 'g1' } });
      expect(prisma.game.update).toHaveBeenCalledWith({
        where: { id: 'g1' },
        data: { analysisStatus: 'PENDING', analysisRequestedAt: new Date('2026-02-02T02:02:02Z') },
      });
      expect(prisma.$transaction).toHaveBeenCalledWith(['delete-op', 'update-op']);
    });
  });

  describe('analyses', () => {
    it('getAnalyses filters by gameId', async () => {
      const { service, prisma } = setup();
      await service.getAnalyses({ gameId: 'g1' });
      expect(prisma.analysis.findMany.mock.calls[0][0].where).toEqual({ gameId: 'g1' });
    });

    it('getAnalysisById returns the analysis or throws NotFound', async () => {
      const { service, prisma } = setup();
      await expect(service.getAnalysisById('missing')).rejects.toThrow(new NotFoundException('Analysis not found'));
      prisma.analysis.findUnique.mockResolvedValue({ id: 'a1' });
      await expect(service.getAnalysisById('a1')).resolves.toEqual({ id: 'a1' });
    });

    it('deleteAnalysis removes it and resets its game to PENDING in one transaction', async () => {
      const { service, prisma } = setup();
      prisma.analysis.findUnique.mockResolvedValue({ id: 'a1', gameId: 'g9' });
      prisma.analysis.delete.mockReturnValue('delete-op');
      prisma.game.update.mockReturnValue('update-op');

      await expect(service.deleteAnalysis('a1')).resolves.toEqual({ success: true });
      expect(prisma.analysis.delete).toHaveBeenCalledWith({ where: { id: 'a1' } });
      expect(prisma.game.update).toHaveBeenCalledWith({ where: { id: 'g9' }, data: { analysisStatus: 'PENDING' } });
      expect(prisma.$transaction).toHaveBeenCalledWith(['delete-op', 'update-op']);
    });

    it('deleteAnalysis throws NotFound for an unknown id', async () => {
      const { service, prisma } = setup();
      await expect(service.deleteAnalysis('missing')).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });
  });

  describe('linked accounts', () => {
    it('getLinkedAccounts filters and never selects OAuth tokens', async () => {
      const { service, prisma } = setup();
      await service.getLinkedAccounts({ userId: 'u1', platform: 'CHESS_COM' });
      const args = prisma.linkedAccount.findMany.mock.calls[0][0];
      expect(args.where).toEqual({ userId: 'u1', platform: 'CHESS_COM' });
      expect(args.select).not.toHaveProperty('accessToken');
      expect(args.select).not.toHaveProperty('refreshToken');
    });

    it('updateLinkedAccount updates an existing account without exposing tokens', async () => {
      const { service, prisma } = setup();
      prisma.linkedAccount.findUnique.mockResolvedValue({ id: 'l1' });
      prisma.linkedAccount.update.mockResolvedValue({ id: 'l1', syncEnabled: false });

      await expect(service.updateLinkedAccount('l1', { syncEnabled: false })).resolves.toEqual({ id: 'l1', syncEnabled: false });
      const args = prisma.linkedAccount.update.mock.calls[0][0];
      expect(args.where).toEqual({ id: 'l1' });
      expect(args.data).toEqual({ syncEnabled: false });
      expect(args.select).not.toHaveProperty('accessToken');
    });

    it.each(['updateLinkedAccount', 'deleteLinkedAccount'])('%s throws NotFound for an unknown id', async (method) => {
      const { service, prisma } = setup();
      await expect((service as any)[method]('missing', {})).rejects.toThrow(
        new NotFoundException('Linked account not found'),
      );
      expect(prisma.linkedAccount.update).not.toHaveBeenCalled();
      expect(prisma.linkedAccount.delete).not.toHaveBeenCalled();
    });

    it('deleteLinkedAccount deletes an existing account', async () => {
      const { service, prisma } = setup();
      prisma.linkedAccount.findUnique.mockResolvedValue({ id: 'l1' });
      await expect(service.deleteLinkedAccount('l1')).resolves.toEqual({ success: true });
      expect(prisma.linkedAccount.delete).toHaveBeenCalledWith({ where: { id: 'l1' } });
    });
  });

  describe('sync jobs', () => {
    it('getSyncJobs filters by userId and status', async () => {
      const { service, prisma } = setup();
      await service.getSyncJobs({ userId: 'u1', status: 'FAILED' });
      expect(prisma.syncJob.findMany.mock.calls[0][0].where).toEqual({ userId: 'u1', status: 'FAILED' });
    });

    it('getSyncJobById returns the job or throws NotFound', async () => {
      const { service, prisma } = setup();
      await expect(service.getSyncJobById('missing')).rejects.toThrow(new NotFoundException('Sync job not found'));
      prisma.syncJob.findUnique.mockResolvedValue({ id: 's1' });
      await expect(service.getSyncJobById('s1')).resolves.toEqual({ id: 's1' });
      expect(prisma.syncJob.findUnique.mock.calls[1][0].select.linkedAccount.select).not.toHaveProperty('accessToken');
    });

    it.each(['QUEUED', 'RUNNING'])('cancelSyncJob cancels a %s job', async (status) => {
      const { service, prisma } = setup();
      prisma.syncJob.findUnique.mockResolvedValue({ id: 's1', status });
      prisma.syncJob.update.mockResolvedValue({ id: 's1', status: 'CANCELLED' });

      await expect(service.cancelSyncJob('s1')).resolves.toEqual({ id: 's1', status: 'CANCELLED' });
      expect(prisma.syncJob.update).toHaveBeenCalledWith({ where: { id: 's1' }, data: { status: 'CANCELLED' } });
    });

    it.each(['COMPLETED', 'FAILED', 'CANCELLED'])('cancelSyncJob refuses a %s job', async (status) => {
      const { service, prisma } = setup();
      prisma.syncJob.findUnique.mockResolvedValue({ id: 's1', status });
      await expect(service.cancelSyncJob('s1')).rejects.toThrow(
        new BadRequestException('Can only cancel queued or running jobs'),
      );
      expect(prisma.syncJob.update).not.toHaveBeenCalled();
    });

    it('retrySyncJob requeues a FAILED job, clears the error and bumps retryCount', async () => {
      const { service, prisma } = setup();
      prisma.syncJob.findUnique.mockResolvedValue({ id: 's1', status: 'FAILED' });

      await service.retrySyncJob('s1');
      expect(prisma.syncJob.update).toHaveBeenCalledWith({
        where: { id: 's1' },
        data: { status: 'QUEUED', errorMessage: null, retryCount: { increment: 1 } },
      });
    });

    it('retrySyncJob refuses a job that has not failed', async () => {
      const { service, prisma } = setup();
      prisma.syncJob.findUnique.mockResolvedValue({ id: 's1', status: 'RUNNING' });
      await expect(service.retrySyncJob('s1')).rejects.toThrow(new BadRequestException('Can only retry failed jobs'));
      expect(prisma.syncJob.update).not.toHaveBeenCalled();
    });

    it.each(['cancelSyncJob', 'retrySyncJob'])('%s throws NotFound for an unknown job', async (method) => {
      const { service } = setup();
      await expect((service as any)[method]('missing')).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('analysis jobs', () => {
    it('getAnalysisJobs filters and orders by priority then recency', async () => {
      const { service, prisma } = setup();
      await service.getAnalysisJobs({ userId: 'u1', status: 'QUEUED' });
      const args = prisma.analysisJob.findMany.mock.calls[0][0];
      expect(args.where).toEqual({ userId: 'u1', status: 'QUEUED' });
      expect(args.orderBy).toEqual([{ priority: 'desc' }, { createdAt: 'desc' }]);
    });

    it('getAnalysisJobById returns the job or throws NotFound', async () => {
      const { service, prisma } = setup();
      await expect(service.getAnalysisJobById('missing')).rejects.toThrow(new NotFoundException('Analysis job not found'));
      prisma.analysisJob.findUnique.mockResolvedValue({ id: 'j1' });
      await expect(service.getAnalysisJobById('j1')).resolves.toEqual({ id: 'j1' });
    });

    it('delegates lifecycle changes to the analysis queue and returns its result', async () => {
      const { service, analysisQueue } = setup();
      analysisQueue.cancel.mockResolvedValue({ status: 'CANCELLED' });
      analysisQueue.retry.mockResolvedValue({ status: 'QUEUED' });
      analysisQueue.updatePriority.mockResolvedValue({ priority: 9 });

      await expect(service.cancelAnalysisJob('j1')).resolves.toEqual({ status: 'CANCELLED' });
      await expect(service.retryAnalysisJob('j1')).resolves.toEqual({ status: 'QUEUED' });
      await expect(service.updateAnalysisJobPriority('j1', 9)).resolves.toEqual({ priority: 9 });
      expect(analysisQueue.cancel).toHaveBeenCalledWith('j1');
      expect(analysisQueue.retry).toHaveBeenCalledWith('j1');
      expect(analysisQueue.updatePriority).toHaveBeenCalledWith('j1', 9);
    });

    it('propagates queue errors', async () => {
      const { service, analysisQueue } = setup();
      analysisQueue.cancel.mockRejectedValue(new NotFoundException('Analysis job not found'));
      await expect(service.cancelAnalysisJob('missing')).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('statistics', () => {
    it('returns per-user statistics and the top 50 openings', async () => {
      const { service, prisma } = setup();
      prisma.userStatistics.findMany.mockResolvedValue([{ id: 's' }]);
      prisma.openingStatistics.findMany.mockResolvedValue([{ id: 'o' }]);

      await expect(service.getUserStatistics('u1')).resolves.toEqual([{ id: 's' }]);
      await expect(service.getOpeningStatistics('u1')).resolves.toEqual([{ id: 'o' }]);
      expect(prisma.userStatistics.findMany.mock.calls[0][0].where).toEqual({ userId: 'u1' });
      expect(prisma.openingStatistics.findMany).toHaveBeenCalledWith({
        where: { userId: 'u1' },
        orderBy: { totalGames: 'desc' },
        take: 50,
      });
      await expect(service.recalculateStatistics('u1')).resolves.toEqual({
        success: true,
        message: 'Statistics recalculation queued',
      });
    });
  });

  describe('fixLichessGames', () => {
    it('fills timeControl and termination from PGN headers, Event and Result', async () => {
      const { service, prisma } = setup();
      prisma.game.findMany.mockResolvedValue([
        // Explicit headers win.
        { id: 'g1', pgn: '[TimeControl "180+2"]\n[Termination "Time forfeit"]', timeControl: null, termination: null },
        // No TimeControl header: derive from Event; decisive result with mate.
        { id: 'g2', pgn: '[Event "Rated Bullet game"]\n[Result "1-0"]\n1. e4 e5 2. Qh5 Nc6 3. Bc4 Nf6 4. Qxf7#', timeControl: '-', termination: '' },
        // Draw result, classical event.
        { id: 'g3', pgn: '[Event "Casual Classical game"]\n[Result "1/2-1/2"]', timeControl: '', termination: null },
        // Already complete timeControl; decisive result without mate.
        { id: 'g4', pgn: '[Result "0-1"]', timeControl: '600+0', termination: null },
        // Nothing derivable: not updated.
        { id: 'g5', pgn: null, timeControl: null, termination: null },
        // Correspondence + ultrabullet take priority over substrings.
        { id: 'g6', pgn: '[Event "Rated UltraBullet game"]', timeControl: null, termination: 'Normal' },
        { id: 'g7', pgn: '[Event "Rated Correspondence game"]', timeControl: null, termination: 'Normal' },
      ]);
      prisma.game.update.mockResolvedValue({});

      const result = await service.fixLichessGames();

      const updates = Object.fromEntries(prisma.game.update.mock.calls.map(([a]) => [a.where.id, a.data]));
      expect(updates).toEqual({
        g1: { timeControl: '180+2', termination: 'Time forfeit' },
        g2: { timeControl: '1+0', termination: 'Checkmate' },
        g3: { timeControl: '30+0', termination: 'Draw' },
        g4: { termination: 'Normal' },
        g6: { timeControl: '0.5+0' },
        g7: { timeControl: 'Correspondence' },
      });
      expect(result).toEqual({
        success: true,
        totalFound: 7,
        updated: 6,
        errors: 0,
        message: 'Fixed 6 Lichess games out of 7 found with missing data',
      });
      expect(prisma.game.findMany.mock.calls[0][0].where.platform).toBe('LICHESS');
    });

    it('counts per-game update failures without aborting the batch', async () => {
      const { service, prisma } = setup();
      prisma.game.findMany.mockResolvedValue([
        { id: 'a', pgn: '[TimeControl "60+0"]', timeControl: null, termination: 'Normal' },
        { id: 'b', pgn: '[TimeControl "300+3"]', timeControl: null, termination: 'Normal' },
      ]);
      prisma.game.update.mockRejectedValueOnce(new Error('db')).mockResolvedValueOnce({});

      await expect(service.fixLichessGames()).resolves.toMatchObject({ totalFound: 2, updated: 1, errors: 1 });
    });
  });
});
