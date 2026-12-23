import { ServiceUnavailableException } from '@nestjs/common';
import { of, throwError } from 'rxjs';
import { GameSyncClient, INTERNAL_API_KEY_HEADER } from './game-sync.client';

describe('GameSyncClient', () => {
    const env = (values: Record<string, string | undefined>) => ({ get: jest.fn((k: string) => values[k]) });
    const configured = env({
        GAME_SYNC_SERVICE_HOST: 'game-sync',
        GAME_SYNC_SERVICE_PORT: '14002',
        INTERNAL_API_KEY: 'k3y',
    });

    it('calls game-sync for the given user with the internal key', async () => {
        const http = { post: jest.fn(() => of({ data: { timestamp: '2026-01-01T00:00:00.000Z' } })) };
        const client = new GameSyncClient(http as any, configured as any);

        const result = await client.triggerUserSync('user/../1');

        expect(result.status).toBe('queued');
        expect(http.post).toHaveBeenCalledWith(
            'http://game-sync:14002/sync/user/user%2F..%2F1',
            {},
            expect.objectContaining({ headers: { [INTERNAL_API_KEY_HEADER]: 'k3y' } }),
        );
    });

    it('surfaces game-sync failures as 503 instead of reporting success', async () => {
        const http = { post: jest.fn(() => throwError(() => new Error('ECONNREFUSED'))) };
        const client = new GameSyncClient(http as any, configured as any);
        await expect(client.triggerUserSync('u1')).rejects.toBeInstanceOf(ServiceUnavailableException);
    });

    it('reports disabled (and makes no call) when the key is not configured', async () => {
        const http = { post: jest.fn() };
        const client = new GameSyncClient(
            http as any,
            env({ GAME_SYNC_SERVICE_HOST: 'game-sync', GAME_SYNC_SERVICE_PORT: '14002' }) as any,
        );
        await expect(client.triggerUserSync('u1')).resolves.toMatchObject({ status: 'disabled' });
        expect(http.post).not.toHaveBeenCalled();
    });
});
