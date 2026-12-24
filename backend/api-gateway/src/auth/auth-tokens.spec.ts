import { Logger, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { AuthService } from './auth.service';
import { UserRoles } from './auth.types';

// Keep test output readable: the service logs on every OAuth flow.
beforeAll(() => Logger.overrideLogger(false));

const CONFIG: Record<string, string> = {
  JWT_SECRET: 'access-secret',
  JWT_EXPIRES_IN: '15m',
  JWT_REFRESH_SECRET: 'refresh-secret',
  JWT_REFRESH_EXPIRES_IN: '7d',
};

const USER_ID = '22222222-2222-2222-2222-222222222222';

function buildUser(overrides: Record<string, unknown> = {}) {
  return {
    id: USER_ID,
    email: 'player@example.com',
    username: 'player',
    emailVerified: true,
    role: UserRoles.USER,
    linkedAccounts: [] as Array<{ platform: string; platformUsername: string; accessToken: string | null }>,
    ...overrides,
  };
}

describe('AuthService tokens', () => {
  let jwt: JwtService;
  let prisma: { user: { findUnique: jest.Mock } };
  let service: AuthService;

  beforeEach(() => {
    // Real JwtService: tokens are actually signed and verified.
    jwt = new JwtService({});
    prisma = { user: { findUnique: jest.fn() } };
    const config = { get: jest.fn((key: string) => CONFIG[key]) };
    service = new AuthService(jwt, config as any, prisma as any);
  });

  const generateTokens = (user: any) => (service as any).generateTokens(user);

  describe('refreshToken', () => {
    it('issues a new token pair for a valid refresh token', async () => {
      const refresh = jwt.sign(
        { sub: USER_ID, email: 'player@example.com', username: 'player', role: 'USER' },
        { secret: CONFIG.JWT_REFRESH_SECRET, expiresIn: '7d' },
      );
      prisma.user.findUnique.mockResolvedValue(buildUser());

      const result = await service.refreshToken(refresh);

      expect(prisma.user.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: USER_ID } }),
      );
      expect(result.user).toMatchObject({ id: USER_ID, username: 'player', role: 'USER' });
      expect(result.tokens.expiresIn).toBe(3600);

      const access = jwt.verify(result.tokens.accessToken, { secret: CONFIG.JWT_SECRET });
      expect(access).toMatchObject({ sub: USER_ID, email: 'player@example.com', username: 'player', role: 'USER' });
      const newRefresh = jwt.verify(result.tokens.refreshToken, { secret: CONFIG.JWT_REFRESH_SECRET });
      expect(newRefresh.sub).toBe(USER_ID);
      // Access token is not valid under the refresh secret and vice versa.
      expect(() => jwt.verify(result.tokens.accessToken, { secret: CONFIG.JWT_REFRESH_SECRET })).toThrow();
      expect(() => jwt.verify(result.tokens.refreshToken, { secret: CONFIG.JWT_SECRET })).toThrow();
    });

    it('rejects a token signed with the access secret instead of the refresh secret', async () => {
      const accessToken = jwt.sign({ sub: USER_ID }, { secret: CONFIG.JWT_SECRET, expiresIn: '15m' });

      await expect(service.refreshToken(accessToken)).rejects.toThrow(
        new UnauthorizedException('Invalid refresh token'),
      );
      expect(prisma.user.findUnique).not.toHaveBeenCalled();
    });

    it('rejects an expired refresh token', async () => {
      const expired = jwt.sign(
        { sub: USER_ID, exp: Math.floor(Date.now() / 1000) - 60 },
        { secret: CONFIG.JWT_REFRESH_SECRET },
      );

      await expect(service.refreshToken(expired)).rejects.toThrow(
        new UnauthorizedException('Invalid refresh token'),
      );
      expect(prisma.user.findUnique).not.toHaveBeenCalled();
    });

    it('rejects garbage input', async () => {
      await expect(service.refreshToken('not-a-jwt')).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('rejects a valid token whose user no longer exists', async () => {
      const refresh = jwt.sign({ sub: USER_ID }, { secret: CONFIG.JWT_REFRESH_SECRET, expiresIn: '7d' });
      prisma.user.findUnique.mockResolvedValue(null);

      await expect(service.refreshToken(refresh)).rejects.toThrow(
        new UnauthorizedException('Invalid refresh token'),
      );
    });

    it('maps a database failure to UnauthorizedException', async () => {
      const refresh = jwt.sign({ sub: USER_ID }, { secret: CONFIG.JWT_REFRESH_SECRET, expiresIn: '7d' });
      prisma.user.findUnique.mockRejectedValue(new Error('db down'));

      await expect(service.refreshToken(refresh)).rejects.toBeInstanceOf(UnauthorizedException);
    });
  });

  describe('generateTokens', () => {
    it('defaults a missing or null role to USER in both the response and the JWT', async () => {
      for (const role of [undefined, null]) {
        const result = await generateTokens(buildUser({ role }));
        expect(result.user.role).toBe(UserRoles.USER);
        expect(jwt.verify(result.tokens.accessToken, { secret: CONFIG.JWT_SECRET }).role).toBe('USER');
      }
    });

    it('keeps an ADMIN role', async () => {
      const result = await generateTokens(buildUser({ role: UserRoles.ADMIN }));
      expect(result.user.role).toBe('ADMIN');
      expect(jwt.verify(result.tokens.accessToken, { secret: CONFIG.JWT_SECRET }).role).toBe('ADMIN');
    });

    it('flattens linked accounts into username and verified fields', async () => {
      const result = await generateTokens(
        buildUser({
          emailVerified: false,
          linkedAccounts: [
            { platform: 'GOOGLE', platformUsername: 'player@gmail.com', accessToken: 'g' },
            { platform: 'CHESS_COM', platformUsername: 'chesscomName', accessToken: null },
            { platform: 'LICHESS', platformUsername: 'lichessName', accessToken: 'lichess-oauth' },
          ],
        }),
      );

      expect(result.user).toEqual({
        id: USER_ID,
        email: 'player@example.com',
        username: 'player',
        role: 'USER',
        isVerified: false,
        chessComUsername: 'chesscomName',
        lichessUsername: 'lichessName',
        lichessVerified: true,
        chessComVerified: false,
      });
    });

    it('returns null usernames and false verification without linked accounts', async () => {
      for (const linkedAccounts of [undefined, []]) {
        const result = await generateTokens(buildUser({ linkedAccounts }));
        expect(result.user).toMatchObject({
          chessComUsername: null,
          lichessUsername: null,
          lichessVerified: false,
          chessComVerified: false,
        });
      }
    });

    it('never leaks secrets such as passwordHash into the response user', async () => {
      const result = await generateTokens(buildUser({ passwordHash: 'hash' }));
      expect(result.user).not.toHaveProperty('passwordHash');
      expect(Object.keys(result.tokens).sort()).toEqual(['accessToken', 'expiresIn', 'refreshToken']);
    });
  });
});
