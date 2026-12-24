import { BadRequestException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { AuthService, CHESS_COM_USERNAME_CHANGE_LIMIT } from './auth.service';
import { ChessComPlayerClient } from '../chess-com/chess-com-player.client';

const USER_ID = '11111111-1111-1111-1111-111111111111';

/**
 * Minimal in-memory Prisma double covering what updateProfile touches,
 * including updateMany's conditional increment and $transaction rollback.
 */
function buildPrisma(initial: { changesUsed: number; chessCom?: string }) {
  const db = {
    user: { id: USER_ID, email: 'u@example.com', username: 'u', passwordHash: 'secret-hash', chessComUsernameChangesUsed: initial.changesUsed },
    accounts: initial.chessCom
      ? [{ userId: USER_ID, platform: 'CHESS_COM', platformUsername: initial.chessCom, accessToken: null, lastSyncAt: new Date(), platformUserId: 'old' }]
      : ([] as any[]),
    others: [] as any[], // accounts of other users
  };
  const client: any = {
    user: {
      findUnique: jest.fn(async ({ where }) =>
        where.id === USER_ID ? { ...db.user, linkedAccounts: db.accounts, profile: null } : null),
      updateMany: jest.fn(async ({ where, data }) => {
        if (db.user.chessComUsernameChangesUsed >= where.chessComUsernameChangesUsed.lt) return { count: 0 };
        db.user.chessComUsernameChangesUsed += data.chessComUsernameChangesUsed.increment;
        return { count: 1 };
      }),
    },
    linkedAccount: {
      findFirst: jest.fn(async ({ where }) => {
        if (where.userId?.not) {
          return db.others.find(a => a.platform === where.platform
            && a.platformUsername.toLowerCase() === where.platformUsername.equals.toLowerCase()) ?? null;
        }
        return db.accounts.find(a => a.platform === where.platform) ?? null;
      }),
      upsert: jest.fn(async ({ create, update }) => {
        const existing = db.accounts.find(a => a.platform === create.platform);
        if (existing) Object.assign(existing, update);
        else db.accounts.push({ ...create, accessToken: null });
      }),
      deleteMany: jest.fn(async ({ where }) => {
        db.accounts = db.accounts.filter(a => a.platform !== where.platform);
      }),
    },
  };
  client.$transaction = jest.fn(async (fn: (tx: any) => Promise<unknown>) => {
    const snapshot = JSON.parse(JSON.stringify({ used: db.user.chessComUsernameChangesUsed, accounts: db.accounts }));
    try {
      return await fn(client);
    } catch (error) {
      db.user.chessComUsernameChangesUsed = snapshot.used;
      db.accounts = snapshot.accounts;
      throw error;
    }
  });
  return { client, db };
}

function build(initial: { changesUsed: number; chessCom?: string }, exists: (u: string) => Promise<boolean> = async () => true) {
  const { client, db } = buildPrisma(initial);
  const playerExists = jest.fn(exists);
  const chessCom = { playerExists } as unknown as ChessComPlayerClient;
  const service = new AuthService({} as any, { get: jest.fn() } as any, client, undefined, chessCom);
  return { service, db, prisma: client, playerExists };
}

describe('Chess.com username change limit', () => {
  it('allows exactly two validated changes, then locks', async () => {
    expect(CHESS_COM_USERNAME_CHANGE_LIMIT).toBe(2);
    const { service, db } = build({ changesUsed: 0 });

    const first = await service.updateProfile(USER_ID, { chessComUsername: 'hikaru' });
    expect(first).toMatchObject({ chessComUsername: 'hikaru', chessComUsernameChangesRemaining: 1 });

    const second = await service.updateProfile(USER_ID, { chessComUsername: 'MagnusCarlsen' });
    expect(second).toMatchObject({ chessComUsername: 'MagnusCarlsen', chessComUsernameChangesRemaining: 0 });

    await expect(service.updateProfile(USER_ID, { chessComUsername: 'fabianocaruana' }))
      .rejects.toThrow(new ForbiddenException('Username change limit reached'));
    expect(db.accounts[0].platformUsername).toBe('MagnusCarlsen');
    expect(db.user.chessComUsernameChangesUsed).toBe(2);
  });

  it('checks the limit before calling Chess.com', async () => {
    const { service, playerExists } = build({ changesUsed: 2, chessCom: 'hikaru' });
    await expect(service.updateProfile(USER_ID, { chessComUsername: 'other' })).rejects.toBeInstanceOf(ForbiddenException);
    expect(playerExists).not.toHaveBeenCalled();
  });

  it('rejects a username Chess.com does not know without using a change', async () => {
    const { service, db } = build({ changesUsed: 1, chessCom: 'hikaru' }, async () => false);
    await expect(service.updateProfile(USER_ID, { chessComUsername: 'no-such-player' }))
      .rejects.toThrow('Username not found on Chess.com. This does not count toward your limit.');
    expect(db.user.chessComUsernameChangesUsed).toBe(1);
    expect(db.accounts[0].platformUsername).toBe('hikaru');
  });

  it('does not use a change when Chess.com cannot be reached', async () => {
    const { service, db } = build({ changesUsed: 0 }, async () => {
      throw new ServiceUnavailableException('Could not reach Chess.com');
    });
    await expect(service.updateProfile(USER_ID, { chessComUsername: 'hikaru' })).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(db.user.chessComUsernameChangesUsed).toBe(0);
  });

  it('treats re-entering the current username (any case) as a no-op without a lookup', async () => {
    const { service, db, playerExists } = build({ changesUsed: 1, chessCom: 'Hikaru' });
    const result = await service.updateProfile(USER_ID, { chessComUsername: ' hikaru ' });
    expect(result).toMatchObject({ chessComUsername: 'Hikaru', chessComUsernameChangesRemaining: 1 });
    expect(playerExists).not.toHaveBeenCalled();
    expect(db.user.chessComUsernameChangesUsed).toBe(1);
  });

  it('works for the same username even when the limit is used up', async () => {
    const { service } = build({ changesUsed: 2, chessCom: 'hikaru' });
    await expect(service.updateProfile(USER_ID, { chessComUsername: 'hikaru' }))
      .resolves.toMatchObject({ chessComUsernameChangesRemaining: 0 });
  });

  it('rejects malformed usernames before any lookup', async () => {
    const { service, playerExists } = build({ changesUsed: 0 });
    for (const bad of ['ab', 'has space', '../../etc', 'x'.repeat(26)]) {
      await expect(service.updateProfile(USER_ID, { chessComUsername: bad })).rejects.toBeInstanceOf(BadRequestException);
    }
    expect(playerExists).not.toHaveBeenCalled();
  });

  it('rejects a username another user has claimed without using a change', async () => {
    const { service, db } = build({ changesUsed: 0 });
    db.others.push({ userId: 'someone-else', platform: 'CHESS_COM', platformUsername: 'Hikaru', accessToken: null });
    await expect(service.updateProfile(USER_ID, { chessComUsername: 'hikaru' })).rejects.toThrow('already claimed');
    expect(db.user.chessComUsernameChangesUsed).toBe(0);
  });

  it('rolls back the used change when saving the account fails', async () => {
    const { service, db, prisma } = build({ changesUsed: 0 });
    prisma.linkedAccount.upsert.mockRejectedValueOnce(Object.assign(new Error('unique'), { code: 'P2002' }));
    await expect(service.updateProfile(USER_ID, { chessComUsername: 'hikaru' })).rejects.toThrow('already claimed');
    expect(db.user.chessComUsernameChangesUsed).toBe(0);
  });

  it('resets the sync cursor when switching to a different account', async () => {
    const { service, db } = build({ changesUsed: 0, chessCom: 'hikaru' });
    await service.updateProfile(USER_ID, { chessComUsername: 'MagnusCarlsen' });
    expect(db.accounts[0]).toMatchObject({ platformUsername: 'MagnusCarlsen', lastSyncAt: null, platformUserId: null });
  });

  it('clearing the username does not refund a change', async () => {
    const { service, db } = build({ changesUsed: 1, chessCom: 'hikaru' });
    await service.updateProfile(USER_ID, { chessComUsername: '' });
    expect(db.accounts).toHaveLength(0);
    expect(db.user.chessComUsernameChangesUsed).toBe(1);
  });

  it('never returns the password hash', async () => {
    const { service } = build({ changesUsed: 0 });
    const result = await service.updateProfile(USER_ID, { chessComUsername: 'hikaru' });
    expect(result).not.toHaveProperty('passwordHash');
    expect(JSON.stringify(result)).not.toContain('secret-hash');
  });
});

describe('ChessComPlayerClient', () => {
  const client = new ChessComPlayerClient();
  const mockFetch = (impl: () => Promise<Partial<Response>>) =>
    jest.spyOn(global, 'fetch').mockImplementation(impl as any);

  afterEach(() => jest.restoreAllMocks());

  it('returns true for 200 and false for 404', async () => {
    mockFetch(async () => ({ status: 200 }));
    await expect(client.playerExists('Hikaru')).resolves.toBe(true);
    mockFetch(async () => ({ status: 404 }));
    await expect(client.playerExists('nobody')).resolves.toBe(false);
  });

  it('queries the lowercased, encoded username', async () => {
    const fetchSpy = mockFetch(async () => ({ status: 200 }));
    await client.playerExists('Hikaru');
    expect(fetchSpy.mock.calls[0][0]).toBe('https://api.chess.com/pub/player/hikaru');
  });

  it('throws 503 for rate limits, server errors and network failures', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const impl of [async () => ({ status: 429 }), async () => ({ status: 502 }), async () => { throw new Error('ECONNRESET'); }]) {
      mockFetch(impl as any);
      await expect(client.playerExists('hikaru')).rejects.toBeInstanceOf(ServiceUnavailableException);
    }
  });
});
