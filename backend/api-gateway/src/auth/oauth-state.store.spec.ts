import { BadRequestException } from '@nestjs/common';
import { OAuthStateStore } from './oauth-state.store';
import { AuthService } from './auth.service';

describe('OAuthStateStore (in-memory fallback)', () => {
    it('returns a value once (single use)', async () => {
        const store = new OAuthStateStore();
        await store.put('s1', { verifier: 'v', userId: null }, 60);
        await expect(store.take('s1')).resolves.toEqual({ verifier: 'v', userId: null });
        await expect(store.take('s1')).resolves.toBeNull();
    });

    it('expires values after their TTL', async () => {
        jest.useFakeTimers();
        try {
            const store = new OAuthStateStore();
            await store.put('s2', { a: 1 }, 1);
            jest.advanceTimersByTime(1500);
            await expect(store.take('s2')).resolves.toBeNull();
        } finally {
            jest.useRealTimers();
        }
    });

    it('rejects unknown or empty states', async () => {
        const store = new OAuthStateStore();
        await expect(store.take('nope')).resolves.toBeNull();
        await expect(store.take('')).resolves.toBeNull();
    });
});

describe('AuthService OAuth state handling', () => {
    const config = { get: jest.fn((k: string) => ({ LICHESS_CLIENT_ID: 'cid', GOOGLE_CLIENT_ID: 'gid' } as any)[k]) };

    it('a Lichess state can only be redeemed once', async () => {
        const store = new OAuthStateStore();
        const svc = new AuthService({} as any, config as any, {} as any, store);
        const { state, url } = await svc.getLichessAuthUrl('user-1');
        expect(url).toContain(`state=${state}`);

        // First redemption consumes the state (the token exchange then fails
        // because there is no network in tests, but the state is gone).
        global.fetch = jest.fn(async () => ({ ok: false, status: 400, text: async () => 'bad code', json: async () => ({}) })) as any;
        await expect(svc.handleLichessCallback('code', state)).rejects.toBeDefined();
        await expect(svc.handleLichessCallback('code', state)).rejects.toThrow(BadRequestException);
        await expect(svc.handleLichessCallback('code', state)).rejects.toThrow('Invalid or expired state parameter');
    });

    it('Google callback rejects a forged state', async () => {
        const svc = new AuthService({} as any, config as any, {} as any, new OAuthStateStore());
        await expect(svc.handleGoogleCallback('code', 'forged')).rejects.toThrow('Invalid or expired state parameter');
    });
});

const REDIS_TEST_URL = process.env.REDIS_TEST_URL;
(REDIS_TEST_URL ? describe : describe.skip)('OAuthStateStore with Redis (integration)', () => {
    const cfg = { get: (k: string) => (k === 'REDIS_URL' ? REDIS_TEST_URL : undefined) } as any;
    let a: OAuthStateStore;
    let b: OAuthStateStore;

    beforeAll(() => {
        a = new OAuthStateStore(cfg);
        b = new OAuthStateStore(cfg);
    });
    afterAll(async () => {
        await a.onModuleDestroy();
        await b.onModuleDestroy();
    });

    it('state created on one instance is redeemable exactly once on another', async () => {
        const state = `test-${Date.now()}-${Math.random()}`;
        await a.put(state, { verifier: 'v1', userId: 'u1' }, 60);
        const [first, second] = await Promise.all([b.take(state), a.take(state)]);
        const values = [first, second].filter(Boolean);
        expect(values).toEqual([{ verifier: 'v1', userId: 'u1' }]);
    });

    it('honours the TTL', async () => {
        const state = `ttl-${Date.now()}`;
        await a.put(state, { x: 1 }, 1);
        await new Promise((r) => setTimeout(r, 1300));
        await expect(b.take(state)).resolves.toBeNull();
    });
});
