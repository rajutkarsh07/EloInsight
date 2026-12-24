import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { JwtStrategy } from './strategies/jwt.strategy';
import { IS_PUBLIC_KEY } from './decorators/public.decorator';

const SECRET = 'access-secret';
const PAYLOAD = { sub: 'user-1', email: 'u@example.com', username: 'u', role: 'USER' as const };

class TestController {
  handler() {
    return undefined;
  }
}

function contextFor(headers: Record<string, string>, handler: () => unknown = TestController.prototype.handler) {
  const request: any = { headers };
  const response: any = {};
  const context = {
    getHandler: () => handler,
    getClass: () => TestController,
    getType: () => 'http',
    getArgs: () => [request, response],
    switchToHttp: () => ({ getRequest: () => request, getResponse: () => response, getNext: () => undefined }),
  } as unknown as ExecutionContext;
  return { context, request };
}

describe('JwtStrategy', () => {
  it('maps the JWT payload to the request user', async () => {
    const strategy = new JwtStrategy({ get: () => SECRET } as any);
    await expect(strategy.validate({ ...PAYLOAD, role: 'ADMIN' })).resolves.toEqual({
      id: 'user-1',
      email: 'u@example.com',
      username: 'u',
      role: 'ADMIN',
    });
  });

  it('refuses to start without JWT_SECRET', () => {
    expect(() => new JwtStrategy({ get: () => undefined } as any)).toThrow(/secret/i);
  });
});

describe('JwtAuthGuard (with the real JwtStrategy registered in passport)', () => {
  const jwt = new JwtService({});
  let reflector: Reflector;
  let guard: JwtAuthGuard;

  beforeAll(() => {
    // Constructing the strategy registers it with passport under 'jwt'.
    new JwtStrategy({ get: (key: string) => (key === 'JWT_SECRET' ? SECRET : undefined) } as any);
  });

  beforeEach(() => {
    reflector = new Reflector();
    guard = new JwtAuthGuard(reflector);
  });

  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

  it('accepts a valid bearer token and attaches the mapped user', async () => {
    const token = jwt.sign(PAYLOAD, { secret: SECRET, expiresIn: '15m' });
    const { context, request } = contextFor(bearer(token));

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(request.user).toEqual({ id: 'user-1', email: 'u@example.com', username: 'u', role: 'USER' });
  });

  it('rejects a request without an Authorization header', async () => {
    const { context, request } = contextFor({});
    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(request.user).toBeUndefined();
  });

  it('rejects a non-Bearer Authorization scheme', async () => {
    const token = jwt.sign(PAYLOAD, { secret: SECRET, expiresIn: '15m' });
    const { context } = contextFor({ authorization: `Basic ${token}` });
    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects a token signed with a different secret (e.g. a refresh token)', async () => {
    const token = jwt.sign(PAYLOAD, { secret: 'refresh-secret', expiresIn: '7d' });
    const { context } = contextFor(bearer(token));
    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects an expired token', async () => {
    const token = jwt.sign({ ...PAYLOAD, exp: Math.floor(Date.now() / 1000) - 30 }, { secret: SECRET });
    const { context } = contextFor(bearer(token));
    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects a tampered token', async () => {
    const token = jwt.sign(PAYLOAD, { secret: SECRET, expiresIn: '15m' });
    const [header, , signature] = token.split('.');
    const forgedPayload = Buffer.from(JSON.stringify({ ...PAYLOAD, role: 'ADMIN' })).toString('base64url');
    const { context } = contextFor(bearer(`${header}.${forgedPayload}.${signature}`));
    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('lets @Public() handlers through without a token and without touching passport', async () => {
    const publicHandler = () => undefined;
    Reflect.defineMetadata(IS_PUBLIC_KEY, true, publicHandler);
    const { context, request } = contextFor({}, publicHandler);

    expect(guard.canActivate(context)).toBe(true);
    expect(request.user).toBeUndefined();
  });

  it('honours @Public() on the controller class', () => {
    class PublicController {
      handler() {
        return undefined;
      }
    }
    Reflect.defineMetadata(IS_PUBLIC_KEY, true, PublicController);
    const { context, request } = contextFor({}, PublicController.prototype.handler);
    (context as any).getClass = () => PublicController;

    expect(guard.canActivate(context)).toBe(true);
    expect(request.user).toBeUndefined();
  });
});
