import { StrictMode } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import AuthCallback from './AuthCallback';

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const fetchMock = vi.fn<typeof fetch>();

function renderAt(url: string) {
    return render(
        <StrictMode>
            <MemoryRouter initialEntries={[url]}>
                <Routes>
                    <Route path="/auth/callback" element={<AuthCallback />} />
                    <Route path="/login" element={<p>login page</p>} />
                </Routes>
            </MemoryRouter>
        </StrictMode>,
    );
}

const jsonResponse = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('AuthCallback', () => {
    beforeEach(() => {
        fetchMock.mockReset();
        vi.stubGlobal('fetch', fetchMock);
        // Swallow the page's delayed redirects (1.5s+); keep short timers that
        // Testing Library's polling relies on.
        const realSetTimeout = window.setTimeout;
        vi.spyOn(window, 'setTimeout').mockImplementation(((handler: TimerHandler, delay?: number, ...args: unknown[]) =>
            (delay ?? 0) >= 1500 ? 0 : realSetTimeout(handler, delay, ...args)) as typeof setTimeout);
    });

    it('exchanges the one-time code exactly once and stores the tokens', async () => {
        fetchMock.mockResolvedValue(jsonResponse(200, {
            provider: 'lichess', username: 'magnus', isNewUser: true,
            accessToken: 'access-1', refreshToken: 'refresh-1',
        }));

        renderAt('/auth/callback?code=abc123');

        expect(await screen.findByText(/account has been created via Lichess/)).toBeInTheDocument();
        // StrictMode runs effects twice; a single-use code must be redeemed once.
        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = fetchMock.mock.calls[0];
        expect(String(url)).toMatch(/\/auth\/exchange$/);
        expect(init).toMatchObject({ method: 'POST', body: JSON.stringify({ code: 'abc123' }) });
        expect(localStorage.getItem('accessToken')).toBe('access-1');
        expect(localStorage.getItem('refreshToken')).toBe('refresh-1');
    });

    it('shows an error and stores nothing when the code is rejected', async () => {
        fetchMock.mockResolvedValue(jsonResponse(401, { message: 'Invalid or expired login code' }));

        renderAt('/auth/callback?code=expired');

        expect(await screen.findByText(/invalid or has expired/)).toBeInTheDocument();
        expect(localStorage.getItem('accessToken')).toBeNull();
        expect(localStorage.getItem('refreshToken')).toBeNull();
    });

    it('does not store a malformed token response', async () => {
        fetchMock.mockResolvedValue(jsonResponse(200, { username: 'magnus', accessToken: 42 }));

        renderAt('/auth/callback?code=abc123');

        expect(await screen.findByText(/returned no tokens/)).toBeInTheDocument();
        expect(localStorage.getItem('accessToken')).toBeNull();
    });

    it('shows the provider error without calling the API', async () => {
        renderAt('/auth/callback?error=Access%20denied');

        expect(await screen.findByText('Access denied')).toBeInTheDocument();
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('rejects a callback that has neither a code nor an error', async () => {
        renderAt('/auth/callback?accessToken=leaked');

        expect(await screen.findByText('Invalid callback parameters')).toBeInTheDocument();
        await waitFor(() => expect(fetchMock).not.toHaveBeenCalled());
        expect(localStorage.getItem('accessToken')).toBeNull();
    });
});
