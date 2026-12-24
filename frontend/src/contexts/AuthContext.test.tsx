import { act, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { AuthProvider, useAuth } from './AuthContext';
import { apiClient } from '../services/apiClient';

function Probe() {
    const { user, isAuthenticated, isLoading, logout } = useAuth();
    return (
        <div>
            <p>{isLoading ? 'loading' : isAuthenticated ? `user:${user?.username}` : 'anonymous'}</p>
            <button onClick={logout}>logout</button>
        </div>
    );
}

const renderProvider = () => render(<AuthProvider><Probe /></AuthProvider>);

describe('AuthContext', () => {
    it('is anonymous without a stored token and does not call the API', async () => {
        const get = vi.spyOn(apiClient, 'get');
        renderProvider();
        expect(await screen.findByText('anonymous')).toBeInTheDocument();
        expect(get).not.toHaveBeenCalled();
    });

    it('loads the current user when a token is stored', async () => {
        localStorage.setItem('accessToken', 'token');
        const get = vi.spyOn(apiClient, 'get').mockResolvedValue({ id: '1', username: 'magnus' });

        renderProvider();

        expect(screen.getByText('loading')).toBeInTheDocument();
        expect(await screen.findByText('user:magnus')).toBeInTheDocument();
        expect(get).toHaveBeenCalledWith('/users/me');
    });

    it('clears an invalid token when loading the user fails', async () => {
        localStorage.setItem('accessToken', 'stale');
        localStorage.setItem('refreshToken', 'stale-refresh');
        vi.spyOn(apiClient, 'get').mockRejectedValue(new Error('401'));
        vi.spyOn(console, 'error').mockImplementation(() => { });

        renderProvider();

        expect(await screen.findByText('anonymous')).toBeInTheDocument();
        expect(localStorage.getItem('accessToken')).toBeNull();
        expect(localStorage.getItem('refreshToken')).toBeNull();
    });

    it('logout clears the session', async () => {
        localStorage.setItem('accessToken', 'token');
        vi.spyOn(apiClient, 'get').mockResolvedValue({ id: '1', username: 'magnus' });
        renderProvider();
        await screen.findByText('user:magnus');

        act(() => screen.getByText('logout').click());

        await waitFor(() => expect(screen.getByText('anonymous')).toBeInTheDocument());
        expect(localStorage.getItem('accessToken')).toBeNull();
    });

    it('useAuth throws outside the provider', () => {
        vi.spyOn(console, 'error').mockImplementation(() => { });
        expect(() => render(<Probe />)).toThrow('useAuth must be used within an AuthProvider');
    });
});
