import { UnauthorizedException } from '@nestjs/common';
import { AuthController } from './auth.controller';
import { AuthService, OAuthLoginResult } from './auth.service';
import { OAuthStateStore } from './oauth-state.store';

const loginResult: OAuthLoginResult = {
  provider: 'lichess',
  username: 'magnus',
  isNewUser: false,
  accessToken: 'access.jwt.token',
  refreshToken: 'refresh.jwt.token',
  expiresIn: 900,
};

function buildService() {
  const config = { get: jest.fn().mockReturnValue(undefined) };
  // No REDIS_URL: the store falls back to its in-memory map.
  const store = new OAuthStateStore(config as any);
  const service = new AuthService({} as any, config as any, {} as any, store);
  return { service, config };
}

describe('OAuth login codes', () => {
  it('redeems a code for the stored tokens exactly once', async () => {
    const { service } = buildService();
    const code = await service.createLoginCode(loginResult);

    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    await expect(service.exchangeLoginCode(code)).resolves.toEqual(loginResult);
    await expect(service.exchangeLoginCode(code)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects unknown, empty and non-string codes', async () => {
    const { service } = buildService();
    for (const bad of ['nope', '', undefined, 42, 'x'.repeat(500)]) {
      await expect(service.exchangeLoginCode(bad as any)).rejects.toBeInstanceOf(UnauthorizedException);
    }
  });

  it('rejects an expired code', async () => {
    jest.useFakeTimers();
    try {
      const { service } = buildService();
      const code = await service.createLoginCode(loginResult);
      jest.advanceTimersByTime(61_000);
      await expect(service.exchangeLoginCode(code)).rejects.toBeInstanceOf(UnauthorizedException);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('AuthController OAuth callbacks', () => {
  const tokens = { accessToken: 'access.jwt.token', refreshToken: 'refresh.jwt.token', expiresIn: 900 };

  function buildController(authService: Partial<AuthService>) {
    const config = { get: jest.fn((key: string) => (key === 'FRONTEND_URL' ? 'https://app.example' : undefined)) };
    return new AuthController(authService as AuthService, config as any);
  }

  async function redirectedTo(run: (res: any) => Promise<void>): Promise<URL> {
    const res = { redirect: jest.fn() };
    await run(res);
    expect(res.redirect).toHaveBeenCalledTimes(1);
    return new URL(res.redirect.mock.calls[0][0]);
  }

  it.each([
    ['lichess', 'lichessCallback', 'handleLichessCallback'],
    ['google', 'googleCallback', 'handleGoogleCallback'],
  ] as const)('%s login redirects with only a one-time code', async (provider, endpoint, handler) => {
    const createLoginCode = jest.fn().mockResolvedValue('one-time-code');
    const controller = buildController({
      [handler]: jest.fn().mockResolvedValue({ username: 'magnus', isNewUser: true, tokens }),
      createLoginCode,
    } as any);

    const url = await redirectedTo(res => (controller as any)[endpoint]('oauth-code', 'state', res));

    expect(url.origin + url.pathname).toBe('https://app.example/auth/callback');
    expect([...url.searchParams.keys()]).toEqual(['code']);
    expect(url.searchParams.get('code')).toBe('one-time-code');
    expect(url.toString()).not.toContain(tokens.accessToken);
    expect(url.toString()).not.toContain(tokens.refreshToken);
    expect(createLoginCode).toHaveBeenCalledWith({ provider, username: 'magnus', isNewUser: true, ...tokens });
  });

  it('sends the user to /login with an error when the OAuth exchange fails', async () => {
    const controller = buildController({
      handleGoogleCallback: jest.fn().mockRejectedValue(new Error('Invalid or expired state parameter')),
    } as any);

    const url = await redirectedTo(res => controller.googleCallback('oauth-code', 'state', res));

    expect(url.pathname).toBe('/login');
    expect(url.searchParams.get('error')).toBe('Invalid or expired state parameter');
  });

  it('POST /auth/exchange returns the redeemed login', async () => {
    const exchangeLoginCode = jest.fn().mockResolvedValue({ provider: 'google', ...tokens });
    const controller = buildController({ exchangeLoginCode } as any);

    await expect(controller.exchange('one-time-code')).resolves.toMatchObject(tokens);
    expect(exchangeLoginCode).toHaveBeenCalledWith('one-time-code');
  });
});
