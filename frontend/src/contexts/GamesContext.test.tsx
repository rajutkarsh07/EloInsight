import { act, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { GamesProvider, useGames } from './GamesContext';
import { apiClient } from '../services/apiClient';

const page = (ids: string[]) => ({
    data: ids.map(id => ({ id, platform: 'lichess', whitePlayer: 'a', blackPlayer: 'b' })),
    pagination: { page: 1, limit: 20, total: ids.length, totalPages: 1 },
});

function Probe() {
    const { games, syncing, loading, error, syncGames, fetchGames } = useGames();
    return (
        <div>
            <p>{syncing ? 'syncing' : 'idle'}</p>
            <p>{loading ? 'loading' : 'loaded'}</p>
            <p>games:{games.map(g => g.id).join(',')}</p>
            <p>error:{error}</p>
            <button onClick={() => syncGames()}>sync</button>
            <button onClick={() => fetchGames(1, 20)}>fetch</button>
        </div>
    );
}

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(r => { resolve = r; });
    return { promise, resolve };
}

describe('GamesContext', () => {
    it('shows the syncing state until the sync request settles, then loads games', async () => {
        const syncRequest = deferred<unknown>();
        const post = vi.spyOn(apiClient, 'post').mockReturnValue(syncRequest.promise as Promise<never>);
        const get = vi.spyOn(apiClient, 'get').mockResolvedValue(page(['g1', 'g2']));
        render(<GamesProvider><Probe /></GamesProvider>);

        act(() => screen.getByText('sync').click());

        expect(await screen.findByText('syncing')).toBeInTheDocument();
        expect(get).not.toHaveBeenCalled();
        // No platform: the backend syncs every linked account (Chess.com and Lichess).
        expect(post).toHaveBeenCalledWith('/games/sync', {});

        await act(async () => syncRequest.resolve({ jobId: 'j1' }));

        expect(await screen.findByText('games:g1,g2')).toBeInTheDocument();
        expect(screen.getByText('idle')).toBeInTheDocument();
        expect(get).toHaveBeenCalledWith('/games?page=1&limit=20');
    });

    it('reports a failed sync and leaves the syncing state', async () => {
        vi.spyOn(apiClient, 'post').mockRejectedValue(new Error('503'));
        vi.spyOn(console, 'error').mockImplementation(() => { });
        render(<GamesProvider><Probe /></GamesProvider>);

        act(() => screen.getByText('sync').click());

        expect(await screen.findByText('error:Failed to sync games')).toBeInTheDocument();
        expect(screen.getByText('idle')).toBeInTheDocument();
    });

    it('serves a repeated page from cache instead of refetching', async () => {
        const get = vi.spyOn(apiClient, 'get').mockResolvedValue(page(['g1']));
        render(<GamesProvider><Probe /></GamesProvider>);

        act(() => screen.getByText('fetch').click());
        expect(await screen.findByText('games:g1')).toBeInTheDocument();
        act(() => screen.getByText('fetch').click());

        await waitFor(() => expect(screen.getByText('loaded')).toBeInTheDocument());
        expect(get).toHaveBeenCalledTimes(1);
    });
});
