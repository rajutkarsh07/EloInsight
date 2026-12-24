import axios, { AxiosError, AxiosHeaders, type AxiosAdapter, type InternalAxiosRequestConfig } from 'axios';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClient } from './apiClient';

/** A response the adapter returns, or a status it fails with. */
function respond(config: InternalAxiosRequestConfig, status: number, data: unknown = {}) {
    const response = { data, status, statusText: String(status), headers: {}, config };
    if (status >= 400) {
        throw new AxiosError('Request failed', String(status), config, null, response);
    }
    return response;
}

const authHeader = (config: InternalAxiosRequestConfig) =>
    AxiosHeaders.from(config.headers).get('Authorization');

function setup(adapter: AxiosAdapter) {
    const client = new ApiClient();
    client.getInstance().defaults.adapter = adapter;
    const redirect = vi
        .spyOn(ApiClient.prototype as unknown as { redirectToLogin: () => void }, 'redirectToLogin')
        .mockImplementation(() => { });
    return { client, redirect };
}

describe('ApiClient', () => {
    beforeEach(() => {
        localStorage.setItem('accessToken', 'old-access');
        localStorage.setItem('refreshToken', 'refresh-1');
    });

    it('sends the stored access token', async () => {
        const seen: unknown[] = [];
        const { client } = setup(async config => {
            seen.push(authHeader(config));
            return respond(config, 200, { ok: true });
        });

        await expect(client.get('/users/me')).resolves.toEqual({ ok: true });
        expect(seen).toEqual(['Bearer old-access']);
    });

    it('refreshes once for concurrent 401s and retries every request with the new token', async () => {
        let releaseRefresh!: () => void;
        const refresh = vi.spyOn(axios, 'post').mockImplementation(
            () => new Promise(resolve => {
                releaseRefresh = () => resolve({ data: { tokens: { accessToken: 'new-access', refreshToken: 'refresh-2' } } });
            }),
        );
        const { client } = setup(async config =>
            authHeader(config) === 'Bearer new-access'
                ? respond(config, 200, { url: config.url })
                : respond(config, 401),
        );

        const results = Promise.all([client.get('/games'), client.get('/users/me'), client.get('/users/dashboard')]);
        await vi.waitFor(() => expect(refresh).toHaveBeenCalled());
        releaseRefresh();

        await expect(results).resolves.toEqual([{ url: '/games' }, { url: '/users/me' }, { url: '/users/dashboard' }]);
        expect(refresh).toHaveBeenCalledTimes(1);
        expect(refresh).toHaveBeenCalledWith(expect.stringMatching(/\/auth\/refresh$/), { refreshToken: 'refresh-1' });
        expect(localStorage.getItem('accessToken')).toBe('new-access');
        expect(localStorage.getItem('refreshToken')).toBe('refresh-2');
    });

    it('does not loop when the refreshed token is rejected too', async () => {
        const refresh = vi.spyOn(axios, 'post').mockResolvedValue({ data: { tokens: { accessToken: 'new-access' } } });
        const adapter = vi.fn(async (config: InternalAxiosRequestConfig) => respond(config, 401));
        const { client } = setup(adapter);

        await expect(client.get('/games')).rejects.toMatchObject({ response: { status: 401 } });
        expect(refresh).toHaveBeenCalledTimes(1);
        expect(adapter).toHaveBeenCalledTimes(2); // original + one retry
    });

    it('clears tokens and redirects to login when the refresh fails', async () => {
        vi.spyOn(axios, 'post').mockRejectedValue(new Error('refresh rejected'));
        const { client, redirect } = setup(async config => respond(config, 401));

        await expect(client.get('/games')).rejects.toMatchObject({ response: { status: 401 } });
        expect(localStorage.getItem('accessToken')).toBeNull();
        expect(localStorage.getItem('refreshToken')).toBeNull();
        expect(redirect).toHaveBeenCalled();
    });

    it('redirects to login without refreshing when there is no refresh token', async () => {
        localStorage.removeItem('refreshToken');
        const refresh = vi.spyOn(axios, 'post');
        const { client, redirect } = setup(async config => respond(config, 401));

        await expect(client.get('/games')).rejects.toBeInstanceOf(AxiosError);
        expect(refresh).not.toHaveBeenCalled();
        expect(redirect).toHaveBeenCalled();
    });

    it('leaves 401s from auth endpoints to the caller', async () => {
        const refresh = vi.spyOn(axios, 'post');
        const { client, redirect } = setup(async config => respond(config, 401));

        await expect(client.post('/auth/exchange', { code: 'x' })).rejects.toBeInstanceOf(AxiosError);
        expect(refresh).not.toHaveBeenCalled();
        expect(redirect).not.toHaveBeenCalled();
    });
});
