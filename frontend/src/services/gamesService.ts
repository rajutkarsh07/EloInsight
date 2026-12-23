import { apiClient } from './apiClient';
import type { Game, GameListResponse } from '../types/api';

export const gamesService = {
    async getGames(params?: {
        page?: number;
        limit?: number;
        platform?: string;
        sortBy?: string;
        order?: 'asc' | 'desc';
    }): Promise<GameListResponse> {
        return apiClient.get<GameListResponse>('/games', { params });
    },

    async getGame(id: string): Promise<Game> {
        return apiClient.get<Game>(`/games/${id}`);
    },

    async syncGames(platform: 'chess.com' | 'lichess'): Promise<{ jobId: string; status: string }> {
        return apiClient.post('/games/sync', { platform });
    },

    /**
     * Queue a Stockfish analysis of a stored game. The server analyses the
     * game's stored PGN; poll GET /analysis/game/:id/status, then read the
     * result with analysisService.getGameAnalysis.
     */
    async requestAnalysis(gameId: string, depth = 20): Promise<{ jobId?: string; status: string }> {
        return apiClient.post(`/analysis/game/${gameId}?async=true`, { depth });
    },
};
