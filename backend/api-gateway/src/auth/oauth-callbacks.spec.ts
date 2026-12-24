import { BadRequestException, Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as crypto from 'crypto';
import { AuthService } from './auth.service';
import { OAuthStateStore } from './oauth-state.store';

// Keep test output readable: the service logs on every OAuth flow.
beforeAll(() => Logger.overrideLogger(false));

const CONFIG: Record<string, string> = {
  JWT_SECRET: 'access-secret',
  JWT_EXPIRES_IN: '15m',
  JWT_REFRESH_SECRET: 'refresh-secret',
  JWT_REFRESH_EXPIRES_IN: '7d',
  LICHESS_CLIENT_ID: 'lichess-client',
  GOOGLE_CLIENT_ID: 'google-client',
  GOOGLE_CLIENT_SECRET: 'google-secret',
};

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function buildPrisma() {
  return {
    user: { findUnique: jest.fn(), create: jest.fn() },
    linkedAccount: { findFirst: jest.fn(), upsert: jest.fn(), update: jest.fn(), create: jest.fn() },
    userProfile: { upsert: jest.fn() },
  };
}

function setup() {
  const config = { get: jest.fn((key: string) => CONFIG[key]) };
  // No REDIS_URL: in-memory state store.
  const store = new OAuthStateStore(config as any);
  const prisma = buildPrisma();
  const jwt = new JwtService({});
  const service = new AuthService(jwt, config as any, prisma as any, store);
  return { service, prisma, jwt, store };
}

let fetchMock: jest.SpyInstance;

beforeEach(() => {
  fetchMock = jest.spyOn(global, 'fetch');
});

afterEach(() => {
  fetchMock.mockRestore();
  jest.useRealTimers();
});

describe('AuthService.handleLichessCallback', () => {
  const LICHESS_USER = { id: 'drnykterstein', username: 'DrNykterstein' };

  function mockLichessOk(user = LICHESS_USER) {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ access_token: 'lio_token', token_type: 'Bearer' }))
      .mockResolvedValueOnce(jsonResponse(user));
  }

  async function startFlow(service: AuthService, userId: string | null) {
    const { url, state } = await service.getLichessAuthUrl(userId);
    return { state, params: new URL(url).searchParams };
  }

  it('rejects an unknown state without calling Lichess', async () => {
    const { service } = setup();
    await expect(service.handleLichessCallback('code', 'unknown')).rejects.toThrow(
      new BadRequestException('Invalid or expired state parameter'),
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects an expired state', async () => {
    jest.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });
    const { service } = setup();
    const { state } = await startFlow(service, null);

    jest.setSystemTime(new Date('2026-01-01T00:10:01Z')); // TTL is 10 minutes
    await expect(service.handleLichessCallback('code', state)).rejects.toBeInstanceOf(BadRequestException);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('accepts a state only once', async () => {
    const { service, prisma } = setup();
    const { state } = await startFlow(service, null);
    mockLichessOk();
    prisma.linkedAccount.findFirst.mockResolvedValue(null);
    prisma.user.create.mockImplementation(async ({ data }) => ({ id: 'new-user', ...data, linkedAccounts: [] }));

    await service.handleLichessCallback('code', state);
    await expect(service.handleLichessCallback('code', state)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('sends the PKCE verifier matching the challenge from the auth URL', async () => {
    const { service, prisma } = setup();
    const { state, params } = await startFlow(service, null);
    mockLichessOk();
    prisma.linkedAccount.findFirst.mockResolvedValue(null);
    prisma.user.create.mockImplementation(async ({ data }) => ({ id: 'new-user', ...data, linkedAccounts: [] }));

    await service.handleLichessCallback('auth-code', state);

    const [tokenUrl, tokenInit] = fetchMock.mock.calls[0];
    expect(tokenUrl).toBe('https://lichess.org/api/token');
    expect(tokenInit.method).toBe('POST');
    const body = new URLSearchParams(tokenInit.body);
    expect(body.get('grant_type')).toBe('authorization_code');
    expect(body.get('code')).toBe('auth-code');
    expect(body.get('client_id')).toBe('lichess-client');
    expect(body.get('redirect_uri')).toBe(params.get('redirect_uri'));
    expect(body.get('redirect_uri')).toBe('http://localhost:14000/api/v1/auth/lichess/callback');
    const challenge = crypto.createHash('sha256').update(body.get('code_verifier')!).digest('base64url');
    expect(challenge).toBe(params.get('code_challenge'));

    const [accountUrl, accountInit] = fetchMock.mock.calls[1];
    expect(accountUrl).toBe('https://lichess.org/api/account');
    expect(accountInit.headers.Authorization).toBe('Bearer lio_token');
  });

  it('creates a new user when the Lichess account is unknown', async () => {
    const { service, prisma, jwt } = setup();
    const { state } = await startFlow(service, null);
    mockLichessOk();
    prisma.linkedAccount.findFirst.mockResolvedValue(null);
    prisma.user.create.mockImplementation(async ({ data }) => ({
      id: 'new-user',
      email: data.email,
      username: data.username,
      emailVerified: data.emailVerified,
      role: 'USER',
      linkedAccounts: [{ ...data.linkedAccounts.create }],
    }));

    const result = await service.handleLichessCallback('code', state);

    expect(prisma.user.create).toHaveBeenCalledWith({
      data: {
        email: 'drnykterstein@lichess.oauth',
        username: 'DrNykterstein',
        emailVerified: true,
        linkedAccounts: {
          create: {
            platform: 'LICHESS',
            platformUsername: 'DrNykterstein',
            platformUserId: 'drnykterstein',
            accessToken: 'lio_token',
          },
        },
      },
      include: { linkedAccounts: true },
    });
    expect(result).toMatchObject({ username: 'DrNykterstein', userId: 'new-user', isNewUser: true });
    expect(jwt.verify(result.tokens!.accessToken, { secret: CONFIG.JWT_SECRET })).toMatchObject({
      sub: 'new-user',
      username: 'DrNykterstein',
      role: 'USER',
    });
  });

  it('logs in an existing user and refreshes the stored Lichess token', async () => {
    const { service, prisma, jwt } = setup();
    const { state } = await startFlow(service, null);
    mockLichessOk();
    prisma.linkedAccount.findFirst.mockResolvedValue({ id: 'link-1', userId: 'existing-user' });
    prisma.user.findUnique.mockResolvedValue({
      id: 'existing-user',
      email: 'magnus@example.com',
      username: 'magnus',
      emailVerified: true,
      role: 'ADMIN',
      linkedAccounts: [],
    });

    const result = await service.handleLichessCallback('code', state);

    expect(prisma.linkedAccount.findFirst).toHaveBeenCalledWith({
      where: { platform: 'LICHESS', platformUsername: { equals: 'DrNykterstein', mode: 'insensitive' } },
      include: { user: true },
    });
    expect(prisma.linkedAccount.update).toHaveBeenCalledWith({
      where: { id: 'link-1' },
      data: { accessToken: 'lio_token', platformUserId: 'drnykterstein' },
    });
    expect(prisma.user.create).not.toHaveBeenCalled();
    expect(result).toMatchObject({ username: 'DrNykterstein', userId: 'existing-user', isNewUser: false });
    expect(jwt.verify(result.tokens!.refreshToken, { secret: CONFIG.JWT_REFRESH_SECRET })).toMatchObject({
      sub: 'existing-user',
      role: 'ADMIN',
    });
  });

  it('fails when the linked account points at a missing user', async () => {
    const { service, prisma } = setup();
    const { state } = await startFlow(service, null);
    mockLichessOk();
    prisma.linkedAccount.findFirst.mockResolvedValue({ id: 'link-1', userId: 'ghost' });
    prisma.user.findUnique.mockResolvedValue(null);

    await expect(service.handleLichessCallback('code', state)).rejects.toThrow(
      new BadRequestException('User account not found'),
    );
    expect(prisma.linkedAccount.update).not.toHaveBeenCalled();
  });

  it('links the Lichess account to the user who started the flow', async () => {
    const { service, prisma } = setup();
    const { state } = await startFlow(service, 'linking-user');
    mockLichessOk();
    prisma.linkedAccount.findFirst.mockResolvedValue(null);

    const result = await service.handleLichessCallback('code', state);

    expect(prisma.linkedAccount.findFirst).toHaveBeenCalledWith({
      where: {
        platform: 'LICHESS',
        platformUsername: { equals: 'DrNykterstein', mode: 'insensitive' },
        userId: { not: 'linking-user' },
      },
    });
    expect(prisma.linkedAccount.upsert).toHaveBeenCalledWith({
      where: { userId_platform: { userId: 'linking-user', platform: 'LICHESS' } },
      update: { platformUsername: 'DrNykterstein', platformUserId: 'drnykterstein', accessToken: 'lio_token' },
      create: {
        userId: 'linking-user',
        platform: 'LICHESS',
        platformUsername: 'DrNykterstein',
        platformUserId: 'drnykterstein',
        accessToken: 'lio_token',
      },
    });
    // Linking never issues tokens or creates users.
    expect(result).toEqual({ username: 'DrNykterstein', userId: 'linking-user', isNewUser: false });
    expect(prisma.user.create).not.toHaveBeenCalled();
  });

  it('refuses to link a Lichess account already linked to another user', async () => {
    const { service, prisma } = setup();
    const { state } = await startFlow(service, 'linking-user');
    mockLichessOk();
    prisma.linkedAccount.findFirst.mockResolvedValue({ id: 'other-link', userId: 'someone-else' });

    await expect(service.handleLichessCallback('code', state)).rejects.toThrow(
      new BadRequestException('This Lichess account is already linked to another user.'),
    );
    expect(prisma.linkedAccount.upsert).not.toHaveBeenCalled();
  });

  it('fails when the token exchange is rejected', async () => {
    const { service, prisma } = setup();
    const { state } = await startFlow(service, null);
    fetchMock.mockResolvedValueOnce(new Response('invalid_grant', { status: 400 }));
    jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);

    await expect(service.handleLichessCallback('code', state)).rejects.toThrow(
      new BadRequestException('Failed to exchange authorization code'),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(prisma.user.create).not.toHaveBeenCalled();
  });

  it('fails when the account lookup is rejected', async () => {
    const { service, prisma } = setup();
    const { state } = await startFlow(service, null);
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ access_token: 'lio_token' }))
      .mockResolvedValueOnce(new Response('unauthorized', { status: 401 }));

    await expect(service.handleLichessCallback('code', state)).rejects.toThrow(
      new BadRequestException('Failed to get Lichess user info'),
    );
    expect(prisma.linkedAccount.findFirst).not.toHaveBeenCalled();
  });
});

describe('AuthService.handleGoogleCallback', () => {
  const GOOGLE_USER = {
    id: 'google-123',
    email: 'Jane.Doe@gmail.com',
    name: 'Jane Doe',
    picture: 'https://lh3.googleusercontent.com/a/pic',
  };

  function mockGoogleOk(user: Record<string, unknown> = GOOGLE_USER) {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ access_token: 'ya29.token' }))
      .mockResolvedValueOnce(jsonResponse(user));
  }

  async function startFlow(service: AuthService) {
    return (await service.getGoogleAuthUrl()).state;
  }

  const existingUser = (linkedAccounts: any[] = []) => ({
    id: 'existing-user',
    email: GOOGLE_USER.email,
    username: 'jane',
    emailVerified: true,
    role: 'USER',
    linkedAccounts,
    profile: null,
  });

  it('rejects an unknown state without calling Google', async () => {
    const { service } = setup();
    await expect(service.handleGoogleCallback('code', 'nope')).rejects.toThrow(
      new BadRequestException('Invalid or expired state parameter'),
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects an expired state', async () => {
    jest.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });
    const { service } = setup();
    const state = await startFlow(service);
    jest.setSystemTime(new Date('2026-01-01T00:11:00Z'));

    await expect(service.handleGoogleCallback('code', state)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('sends the code and client credentials to the token endpoint', async () => {
    const { service, prisma } = setup();
    const state = await startFlow(service);
    mockGoogleOk();
    prisma.user.findUnique.mockResolvedValueOnce(existingUser()).mockResolvedValueOnce(existingUser());

    await service.handleGoogleCallback('g-code', state);

    const [tokenUrl, tokenInit] = fetchMock.mock.calls[0];
    expect(tokenUrl).toBe('https://oauth2.googleapis.com/token');
    const body = new URLSearchParams(tokenInit.body);
    expect(Object.fromEntries(body)).toEqual({
      code: 'g-code',
      client_id: 'google-client',
      client_secret: 'google-secret',
      redirect_uri: 'http://localhost:14000/api/v1/auth/google/callback',
      grant_type: 'authorization_code',
    });
    const [infoUrl, infoInit] = fetchMock.mock.calls[1];
    expect(infoUrl).toBe('https://www.googleapis.com/oauth2/v2/userinfo');
    expect(infoInit.headers.Authorization).toBe('Bearer ya29.token');
  });

  it('creates a new user with a sanitized username, Google link and avatar profile', async () => {
    const { service, prisma, jwt } = setup();
    const state = await startFlow(service);
    mockGoogleOk();
    prisma.user.findUnique.mockResolvedValue(null); // no user by email, username free
    prisma.user.create.mockImplementation(async ({ data }) => ({
      id: 'new-user',
      email: data.email,
      username: data.username,
      emailVerified: true,
      role: null,
      linkedAccounts: [],
    }));

    const result = await service.handleGoogleCallback('code', state);

    expect(prisma.user.findUnique).toHaveBeenNthCalledWith(2, { where: { username: 'jane_doe' } });
    expect(prisma.user.create).toHaveBeenCalledWith({
      data: {
        email: 'Jane.Doe@gmail.com',
        username: 'jane_doe',
        emailVerified: true,
        linkedAccounts: {
          create: {
            platform: 'GOOGLE',
            platformUsername: 'Jane.Doe@gmail.com',
            platformUserId: 'google-123',
            avatarUrl: GOOGLE_USER.picture,
            accessToken: 'ya29.token',
          },
        },
        profile: { create: { avatarUrl: GOOGLE_USER.picture } },
      },
      include: { linkedAccounts: true, profile: true },
    });
    expect(result).toMatchObject({
      email: 'Jane.Doe@gmail.com',
      name: 'Jane Doe',
      username: 'jane_doe',
      userId: 'new-user',
      isNewUser: true,
    });
    expect(jwt.verify(result.tokens.accessToken, { secret: CONFIG.JWT_SECRET })).toMatchObject({
      sub: 'new-user',
      role: 'USER',
    });
  });

  it('falls back to the email local part, truncates to 20 chars and de-duplicates the username', async () => {
    jest.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });
    const { service, prisma } = setup();
    const state = await startFlow(service);
    mockGoogleOk({ id: 'g-2', email: 'a.very.long.local.part.name@example.com' }); // no name, no picture
    prisma.user.findUnique
      .mockResolvedValueOnce(null) // by email
      .mockResolvedValueOnce({ id: 'taken' }); // username collision
    prisma.user.create.mockImplementation(async ({ data }) => ({ id: 'new-user', ...data, linkedAccounts: [] }));

    const result = await service.handleGoogleCallback('code', state);

    const expected = `a_very_long_local_pa_${Date.now().toString(36)}`;
    const { data } = prisma.user.create.mock.calls[0][0];
    expect(data.username).toBe(expected);
    expect(data.profile).toBeUndefined();
    expect(data.linkedAccounts.create.avatarUrl).toBeNull();
    expect(result.name).toBe('a.very.long.local.part.name');
    expect(result.username).toBe(expected);
  });

  it('logs in an existing user and creates a Google link when none exists', async () => {
    const { service, prisma } = setup();
    const state = await startFlow(service);
    mockGoogleOk();
    const refreshed = existingUser([{ platform: 'GOOGLE', platformUsername: GOOGLE_USER.email, accessToken: 'ya29.token' }]);
    prisma.user.findUnique.mockResolvedValueOnce(existingUser()).mockResolvedValueOnce(refreshed);

    const result = await service.handleGoogleCallback('code', state);

    expect(prisma.linkedAccount.create).toHaveBeenCalledWith({
      data: {
        userId: 'existing-user',
        platform: 'GOOGLE',
        platformUsername: GOOGLE_USER.email,
        platformUserId: 'google-123',
        avatarUrl: GOOGLE_USER.picture,
        accessToken: 'ya29.token',
      },
    });
    expect(prisma.linkedAccount.update).not.toHaveBeenCalled();
    expect(prisma.userProfile.upsert).toHaveBeenCalledWith({
      where: { userId: 'existing-user' },
      update: { avatarUrl: GOOGLE_USER.picture },
      create: { userId: 'existing-user', avatarUrl: GOOGLE_USER.picture },
    });
    expect(prisma.user.create).not.toHaveBeenCalled();
    expect(result).toMatchObject({ username: 'jane', userId: 'existing-user', isNewUser: false });
  });

  it('updates an existing Google link and skips the avatar when Google has none', async () => {
    const { service, prisma } = setup();
    const state = await startFlow(service);
    mockGoogleOk({ ...GOOGLE_USER, picture: undefined });
    const user = existingUser([{ id: 'g-link', platform: 'GOOGLE', platformUsername: GOOGLE_USER.email, accessToken: 'old' }]);
    prisma.user.findUnique.mockResolvedValueOnce(user).mockResolvedValueOnce(user);

    const result = await service.handleGoogleCallback('code', state);

    expect(prisma.linkedAccount.update).toHaveBeenCalledWith({
      where: { id: 'g-link' },
      data: { accessToken: 'ya29.token', platformUserId: 'google-123', avatarUrl: null },
    });
    expect(prisma.linkedAccount.create).not.toHaveBeenCalled();
    expect(prisma.userProfile.upsert).not.toHaveBeenCalled();
    expect(result.isNewUser).toBe(false);
  });

  it('fails when the token exchange is rejected', async () => {
    const { service, prisma } = setup();
    const state = await startFlow(service);
    fetchMock.mockResolvedValueOnce(new Response('bad code', { status: 400 }));
    jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);

    await expect(service.handleGoogleCallback('code', state)).rejects.toThrow(
      new BadRequestException('Failed to exchange authorization code'),
    );
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
  });

  it('fails when the userinfo lookup is rejected', async () => {
    const { service, prisma } = setup();
    const state = await startFlow(service);
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ access_token: 'ya29.token' }))
      .mockResolvedValueOnce(new Response('nope', { status: 401 }));

    await expect(service.handleGoogleCallback('code', state)).rejects.toThrow(
      new BadRequestException('Failed to get Google user info'),
    );
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
  });
});
